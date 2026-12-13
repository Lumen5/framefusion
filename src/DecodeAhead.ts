export type DecodeAheadLimits = {
    maxFrames?: number;
    maxBytes?: number;
};

export type DecodeAheadStats = {
    hits: number;
    waits: number;
    misses: number;
    waitMs: number;
    depth: number;
    peakDepth: number;
    queuedFrames: number;
    queuedBytes: number;
};

export interface AheadBatch {
    frameCount: number;
    bytes: number;
    end: boolean;
}

type Entry<B> = { batch: B; error?: undefined; } | { batch?: undefined; error: unknown; };

export const DEFAULT_DECODE_AHEAD_MAX_FRAMES = 8;
export const DEFAULT_DECODE_AHEAD_MAX_BYTES = 64 * 1024 * 1024;
const FULL_HITS_BEFORE_SHRINK = 60;

export class DecodeAhead<B extends AheadBatch> {
    readonly #produce: () => Promise<B>;
    readonly #discard: (batch: B) => void;
    readonly #maxFrames: number;
    readonly #maxBytes: number;

    #queue: Entry<B>[] = [];
    #inFlight: Promise<void> | null = null;
    #wake: (() => void) | null = null;
    #generation = 0;
    #runningGeneration = -1;
    #ended = false;

    #depth = 1;
    #peakDepth = 1;
    #fullHits = 0;
    #hits = 0;
    #waits = 0;
    #misses = 0;
    #waitMs = 0;

    constructor({
        produce,
        discard,
        maxFrames = DEFAULT_DECODE_AHEAD_MAX_FRAMES,
        maxBytes = DEFAULT_DECODE_AHEAD_MAX_BYTES,
    }: DecodeAheadLimits & { produce: () => Promise<B>; discard: (batch: B) => void; }) {
        this.#produce = produce;
        this.#discard = discard;
        this.#maxFrames = Math.max(1, Math.floor(maxFrames));
        this.#maxBytes = Math.max(1, maxBytes);
    }

    get stats(): DecodeAheadStats {
        return {
            hits: this.#hits,
            waits: this.#waits,
            misses: this.#misses,
            waitMs: this.#waitMs,
            depth: this.#depth,
            peakDepth: this.#peakDepth,
            queuedFrames: this.#queuedFrames(),
            queuedBytes: this.#queuedBytes(),
        };
    }

    get batches(): B[] {
        return this.#queue.filter(entry => entry.batch).map(entry => entry.batch);
    }

    start() {
        if (this.#ended || this.#runningGeneration === this.#generation) {
            return;
        }
        this.#runningGeneration = this.#generation;
        void this.#run(this.#generation);
    }

    async take(): Promise<B> {
        if (this.#queue.length === 0) {
            await this.#waitForEntry();
        }
        else {
            this.#countHit();
        }
        const entry = this.#queue.shift();
        this.#wakeUp();
        if (entry.error !== undefined) {
            throw entry.error;
        }
        return entry.batch;
    }

    async stop() {
        this.#generation++;
        this.#runningGeneration = -1;
        this.#wakeUp();
        const inFlight = this.#inFlight;
        this.#inFlight = null;
        await inFlight;
        for (const entry of this.#queue) {
            if (entry.batch) {
                this.#discard(entry.batch);
            }
        }
        this.#queue = [];
        this.#ended = false;
        this.#fullHits = 0;
    }

    async #run(generation: number) {
        while (generation === this.#generation && !this.#ended) {
            if (this.#isFull()) {
                await new Promise<void>(resolve => {
                    this.#wake = resolve;
                });
                continue;
            }
            await this.#step();
        }
        if (generation === this.#generation) {
            this.#runningGeneration = -1;
        }
    }

    async #waitForEntry() {
        const running = this.#runningGeneration === this.#generation;
        if (!running) {
            this.#misses++;
        }
        else {
            this.#waits++;
            this.#fullHits = 0;
            this.#depth = Math.min(this.#maxFrames, this.#depth + 1);
            this.#peakDepth = Math.max(this.#peakDepth, this.#depth);
        }
        const startedAt = performance.now();
        while (this.#queue.length === 0) {
            await this.#step();
        }
        if (running) {
            this.#waitMs += performance.now() - startedAt;
        }
    }

    #countHit() {
        this.#hits++;
        if (this.#queuedFrames() < this.#depth) {
            this.#fullHits = 0;
            return;
        }
        this.#fullHits++;
        if (this.#fullHits >= FULL_HITS_BEFORE_SHRINK) {
            this.#fullHits = 0;
            this.#depth = Math.max(1, this.#depth - 1);
        }
    }

    #step(): Promise<void> {
        if (this.#inFlight) {
            return this.#inFlight;
        }
        const generation = this.#generation;
        const settle = (entry: Entry<B>) => {
            if (generation !== this.#generation) {
                if (entry.batch) {
                    this.#discard(entry.batch);
                }
                return;
            }
            this.#inFlight = null;
            this.#queue.push(entry);
            if (entry.error !== undefined || entry.batch.end) {
                this.#ended = true;
            }
        };
        const inFlight = this.#produce().then(
            batch => settle({ batch }),
            error => settle({ error: error ?? new Error('Decoding ahead failed') })
        );
        this.#inFlight = inFlight;
        return inFlight;
    }

    #wakeUp() {
        const wake = this.#wake;
        this.#wake = null;
        wake?.();
    }

    #isFull() {
        return this.#queuedFrames() >= this.#depth || this.#queuedBytes() >= this.#maxBytes;
    }

    #queuedFrames() {
        return this.#queue.reduce((sum, entry) => sum + (entry.batch?.frameCount ?? 0), 0);
    }

    #queuedBytes() {
        return this.#queue.reduce((sum, entry) => sum + (entry.batch?.bytes ?? 0), 0);
    }
}
