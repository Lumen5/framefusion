import { describe, it, expect } from 'vitest';
import { DecodeAhead } from '../src/DecodeAhead';

type FakeBatch = {
    id: number;
    frameCount: number;
    bytes: number;
    end: boolean;
};

const settle = () => new Promise(resolve => setImmediate(resolve));

const createProducer = ({ frameCount = 1, bytes = 1, endAt = -1, failAt = -1, auto = false } = {}) => {
    const resolvers: Array<() => void> = [];
    let calls = 0;
    const produce = (): Promise<FakeBatch> => {
        const id = calls++;
        if (id === failAt) {
            return Promise.reject(new Error('decode failed'));
        }
        const batch = { id, frameCount, bytes, end: id === endAt };
        if (auto) {
            return Promise.resolve(batch);
        }
        return new Promise(resolve => resolvers.push(() => resolve(batch)));
    };
    const resolveNext = async() => {
        resolvers.shift()?.();
        await settle();
    };
    return {
        produce,
        resolveNext,
        get calls() {
            return calls;
        },
        get pending() {
            return resolvers.length;
        },
        async drain() {
            while (resolvers.length) {
                await resolveNext();
            }
        },
    };
};

const createAhead = (producer: ReturnType<typeof createProducer>, limits: { maxFrames?: number; maxBytes?: number; } = {}) => {
    const discarded: FakeBatch[] = [];
    const ahead = new DecodeAhead<FakeBatch>({
        produce: producer.produce,
        discard: batch => discarded.push(batch),
        ...limits,
    });
    return { ahead, discarded };
};

const takeWithUnderrun = async(ahead: DecodeAhead<FakeBatch>, producer: ReturnType<typeof createProducer>) => {
    const taking = ahead.take();
    await producer.resolveNext();
    return taking;
};

describe('DecodeAhead', () => {
    it('returns the next batch without waiting once it has been decoded ahead', async() => {
        // Arrange
        const producer = createProducer({ auto: true });
        const { ahead } = createAhead(producer);
        ahead.start();
        await settle();

        // Act
        const batch = await ahead.take();

        // Assert
        expect(batch.id).toBe(0);
        expect(ahead.stats.hits).toBe(1);
        expect(ahead.stats.waits).toBe(0);
    });

    it('produces on demand without counting a wait before read-ahead starts', async() => {
        // Arrange
        const producer = createProducer({ auto: true });
        const { ahead } = createAhead(producer);

        // Act
        const batch = await ahead.take();

        // Assert
        expect(batch.id).toBe(0);
        expect(ahead.stats.misses).toBe(1);
        expect(ahead.stats.waits).toBe(0);
        expect(ahead.stats.depth).toBe(1);
    });

    it('grows the depth each time the consumer has to wait', async() => {
        // Arrange
        const producer = createProducer();
        const { ahead } = createAhead(producer, { maxFrames: 8 });
        ahead.start();

        // Act
        await takeWithUnderrun(ahead, producer);
        await takeWithUnderrun(ahead, producer);

        // Assert
        expect(ahead.stats.waits).toBe(2);
        expect(ahead.stats.depth).toBe(3);
    });

    it('does not call the decoder again while the queue is full', async() => {
        // Arrange
        const producer = createProducer({ auto: true });
        const { ahead } = createAhead(producer);

        // Act
        ahead.start();
        for (let i = 0; i < 10; i++) {
            await settle();
        }

        // Assert
        expect(producer.calls).toBe(1);
        expect(ahead.stats.queuedFrames).toBe(1);
    });

    it('never queues more frames than maxFrames', async() => {
        // Arrange
        const producer = createProducer({ frameCount: 1 });
        const { ahead } = createAhead(producer, { maxFrames: 4, maxBytes: 1000 });
        ahead.start();
        for (let i = 0; i < 10; i++) {
            await takeWithUnderrun(ahead, producer);
        }

        // Act
        await producer.drain();

        // Assert
        expect(ahead.stats.depth).toBe(4);
        expect(ahead.stats.queuedFrames).toBe(4);
        expect(producer.calls).toBe(10 + 4);
    });

    it('stops reading ahead once the queued bytes reach maxBytes', async() => {
        // Arrange
        const producer = createProducer({ frameCount: 1, bytes: 10 });
        const { ahead } = createAhead(producer, { maxFrames: 8, maxBytes: 25 });
        ahead.start();
        for (let i = 0; i < 10; i++) {
            await takeWithUnderrun(ahead, producer);
        }

        // Act
        await producer.drain();

        // Assert
        expect(ahead.stats.queuedFrames).toBe(3);
        expect(ahead.stats.queuedBytes).toBe(30);
    });

    it('shrinks the depth when the queue stays full and the consumer never waits', async() => {
        // Arrange
        const producer = createProducer();
        const { ahead } = createAhead(producer, { maxFrames: 8 });
        ahead.start();
        await takeWithUnderrun(ahead, producer);
        await takeWithUnderrun(ahead, producer);
        await producer.drain();
        const grownDepth = ahead.stats.depth;

        // Act
        for (let i = 0; i < 200; i++) {
            await ahead.take();
            await producer.drain();
        }

        // Assert
        expect(grownDepth).toBe(3);
        expect(ahead.stats.depth).toBeLessThan(grownDepth);
        expect(ahead.stats.depth).toBeGreaterThanOrEqual(1);
        expect(ahead.stats.waits).toBe(2);
    });

    it('discards queued batches on stop', async() => {
        // Arrange
        const producer = createProducer({ auto: true });
        const { ahead, discarded } = createAhead(producer);
        ahead.start();
        await settle();

        // Act
        await ahead.stop();

        // Assert
        expect(discarded.map(b => b.id)).toEqual([0]);
        expect(ahead.stats.queuedFrames).toBe(0);
        expect(ahead.stats.queuedBytes).toBe(0);
    });

    it('waits for the batch in flight on stop and discards it', async() => {
        // Arrange
        const producer = createProducer();
        const { ahead, discarded } = createAhead(producer);
        ahead.start();
        let stopped = false;

        // Act
        const stopping = ahead.stop().then(() => {
            stopped = true;
        });
        await settle();
        const stoppedBeforeDecodeFinished = stopped;
        await producer.resolveNext();
        await stopping;

        // Assert
        expect(stoppedBeforeDecodeFinished).toBe(false);
        expect(discarded.map(b => b.id)).toEqual([0]);
        expect(producer.calls).toBe(1);
    });

    it('reads ahead again after stop and start', async() => {
        // Arrange
        const producer = createProducer({ auto: true });
        const { ahead } = createAhead(producer);
        ahead.start();
        await settle();
        await ahead.stop();

        // Act
        ahead.start();
        await settle();
        const batch = await ahead.take();

        // Assert
        expect(batch.id).toBe(1);
        expect(ahead.stats.hits).toBe(1);
    });

    it('stops reading ahead at the end of the stream', async() => {
        // Arrange
        const producer = createProducer({ endAt: 1 });
        const { ahead } = createAhead(producer, { maxFrames: 8 });
        ahead.start();
        for (let i = 0; i < 3; i++) {
            await takeWithUnderrun(ahead, producer);
        }

        // Act
        await producer.drain();

        // Assert
        expect(producer.calls).toBe(3);
        expect(producer.pending).toBe(0);
    });

    it('rethrows a decode error on take and stops reading ahead', async() => {
        // Arrange
        const producer = createProducer({ auto: true, failAt: 0 });
        const { ahead } = createAhead(producer, { maxFrames: 8 });
        ahead.start();
        await settle();

        // Act
        const taking = ahead.take();

        // Assert
        await expect(taking).rejects.toThrow('decode failed');
        expect(producer.calls).toBe(1);
    });
});
