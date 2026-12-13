import tls from 'tls';
import type {
    Packet,
    Demuxer,
    Decoder,
    Filterer,
    Frame,
    FrameRing,
    Stream
} from '../native';
import native from '../native';
import type { CpuFrame, GpuFrame, ImageData } from '../types';
import { BaseExtractor } from '../BaseExtractor';
import type { Extractor, ExtractorArgs, InterpolateMode } from '../../framefusion';
import { DownloadVideoURL } from '../DownloadVideoURL';
import { DecodeAhead } from '../DecodeAhead';
import type { DecodeAheadStats } from '../DecodeAhead';

const VERBOSE = false;

/**
 * RGBA format need one byte for every components: r, g, b and a
 */
export const RGBA_PIXEL_SIZE = 4;

const NVIDIA_DECODERS: Record<string, string> = {
    h264: 'h264_cuvid',
    hevc: 'hevc_cuvid',
    av1: 'av1_cuvid',
    mpeg1video: 'mpeg1_cuvid',
    mpeg2video: 'mpeg2_cuvid',
    mpeg4: 'mpeg4_cuvid',
    vc1: 'vc1_cuvid',
};

const ORIGINAL_PIXEL_FORMAT_CONVERSIONS: Record<string, string> = {
    p010le: 'yuv420p10le',
};

const NVIDIA_DECODER_PIXEL_FORMATS: Record<string, string> = {
    yuv420p: 'nv12',
    yuvj420p: 'nv12',
    yuv420p10le: 'p010le',
};

const BYTES_PER_PIXEL: Record<string, number> = {
    nv12: 1.5,
    yuv420p: 1.5,
    yuvj420p: 1.5,
    yuva420p: 2.5,
    p010le: 3,
    yuv420p10le: 3,
    rgba: 4,
};

const DEFAULT_BYTES_PER_PIXEL = 4;

type DecodedBatch = {
    packet: null | Packet;
    frames: Frame[];
    filtered: Frame[];
    frameCount: number;
    bytes: number;
    end: boolean;
};

const nvidiaDecoderProbes = new Map<string, Promise<string | null>>();

const openNvidiaDecoder = (demuxer: Demuxer, streamIndex: number): Promise<string | null> => {
    const { name, format } = demuxer.streams[streamIndex].codecpar;
    const decoderName = NVIDIA_DECODERS[name];
    if (!decoderName || !NVIDIA_DECODER_PIXEL_FORMATS[format]) {
        return Promise.resolve(null);
    }
    const key = `${decoderName}:${format}`;
    let probe = nvidiaDecoderProbes.get(key);
    if (!probe) {
        probe = probeNvidiaDecoder(demuxer, streamIndex, decoderName);
        nvidiaDecoderProbes.set(key, probe);
    }
    return probe;
};

const probeNvidiaDecoder = async(demuxer: Demuxer, streamIndex: number, decoderName: string): Promise<string | null> => {
    try {
        await native.prepareCudaDevice();
        const probe = native.decoder({ demuxer, stream_index: streamIndex, name: decoderName });
        await probe.flush();
        await probe.close();
        return decoderName;
    }
    catch (e) {
        console.warn(`NVIDIA decoder ${decoderName} is unavailable, using software decoding: ${e.message}`);
        return null;
    }
};

const createDecoder = ({
    demuxer,
    streamIndex,
    threadCount,
    nvidiaDecoderName,
    hardwareFrames,
}: {
    demuxer: Demuxer;
    streamIndex: number;
    threadCount: number;
    nvidiaDecoderName: string | null;
    hardwareFrames: boolean;
}): Decoder => {
    const commonParams = {
        width: demuxer.streams[streamIndex].codecpar.width,
        height: demuxer.streams[streamIndex].codecpar.height,
        pix_fmt: demuxer.streams[streamIndex].codecpar.format,
        thread_count: threadCount,
    };

    if (nvidiaDecoderName) {
        return native.decoder({
            ...commonParams,
            demuxer: demuxer,
            stream_index: streamIndex,
            name: nvidiaDecoderName,
            hardware_frames: hardwareFrames,
        });
    }

    if (demuxer.streams[streamIndex].codecpar.name === 'vp8') {
        return native.decoder({
            ...commonParams,
            name: 'libvpx',
        });
    }

    if (demuxer.streams[streamIndex].codecpar.name === 'vp9') {
        return native.decoder({
            ...commonParams,
            name: 'libvpx-vp9',
        });
    }

    return native.decoder({
        ...commonParams,
        demuxer: demuxer,
        stream_index: streamIndex,
    });
};

/**
 * A filter to convert between color spaces.
 * An example would be YUV to RGB, for mp4 to png conversion.
 */
const createFilter = async({
    stream,
    decoderPixelFormat = stream.codecpar.format,
    outputPixelFormat,
    interpolateFps,
    interpolateMode = 'fast',
}: {
    stream: Stream;
    decoderPixelFormat?: string;
    outputPixelFormat: string;
    interpolateFps?: number;
    interpolateMode?: InterpolateMode;
}): Promise<Filterer> => {
    if (!stream.codecpar.format) {
        return null;
    }

    let filterSpec = [`[in0:v]format=${stream.codecpar.format}`];

    if (interpolateFps) {
        if (interpolateMode === 'high-quality') {
            filterSpec = [...filterSpec, `minterpolate=fps=${interpolateFps}`];
        }
        else if (interpolateMode === 'fast') {
            filterSpec = [...filterSpec, `fps=${interpolateFps}`];
        }
        else {
            throw new Error(`Unexpected interpolation mode: ${interpolateMode}`);
        }
    }

    const filterSpecStr = filterSpec.join(', ') + '[out0:v]';

    VERBOSE && console.log(`filterSpec: ${filterSpecStr}`);

    return native.filterer({
        filterType: 'video',
        inputParams: [
            {
                name: 'in0:v',
                width: stream.codecpar.width,
                height: stream.codecpar.height,
                pixelFormat: decoderPixelFormat,
                timeBase: stream.time_base,
                pixelAspect: stream.sample_aspect_ratio,
                ...(decoderPixelFormat !== stream.codecpar.format && {
                    colorSpace: stream.codecpar.color_space,
                    colorRange: stream.codecpar.color_range,
                }),
            },
        ],
        outputParams: [
            {
                name: 'out0:v',
                pixelFormat: outputPixelFormat,
            },
        ],
        filterSpec: filterSpecStr,
    });
};

const HTTP_INPUT_OPTIONS = {
    reconnect: 1,
    reconnect_on_network_error: 1,
    reconnect_delay_max: 5,
    rw_timeout: 30_000_000,
    read_ahead_limit: -1,
    ca_pem: tls.rootCertificates.join('\n'),
};

const STREAM_TYPE_VIDEO = 'video';
const STREAM_TYPE_AUDIO = 'audio';
const MAX_RECURSION = 5;

/**
 * A simple extractor that uses FFmpeg to extract frames from a video file.
 */
export class FFmpegExtractor extends BaseExtractor implements Extractor {
    /**
     * The demuxer reads the file and outputs packet streams
     */
    #demuxer: Demuxer = null;

    #downloadedVideo: DownloadVideoURL | null = null;

    /**
     * The decoder reads packets and can output raw frame data
     */
    #decoder: Decoder = null;
    #decoderDrained = false;

    /**
     * Packets can be filtered to change colorspace, fps and add various effects. If there are no colorspace changes or
     * filters, filter might not be necessary.
     */
    #filterer: Filterer = null;

    #frameRing: FrameRing | null = null;

    #decodeAhead: DecodeAhead<DecodedBatch> | null = null;

    #prefiltered: Frame[] | null = null;

    #hardwareBytesPerPixel = DEFAULT_BYTES_PER_PIXEL;

    /**
     * This is where we store filtered frames from each previously processed packet.
     * We keep these in chronological order. We hang on to them for two reasons:
     * 1. so we can return them if we get a request for the same time again
     * 2. so we can return frames close the end of the stream. When such a frame is requested we have to flush
     * the encoder to get the last few frames. This avoids having to re-create an encoder.
     */
    #filteredFramesPacket: undefined[] | Array<Array<Frame>> = [];

    /**
     * This contains the last raw frames we read from the demuxer. We use it as a starting point for each new query. We
     * do this ensure we don't skip any frames.
     */
    #frames = [];

    #retiredFrames: Frame[] = [];

    #closingDecoders: Promise<void>[] = [];

    /**
     * This contains the last packet we read from the demuxer. We use it as a starting point for each new query. We do
     * this ensure we don't skip any frames.
     */
    #packet: null | Packet = null;

    /**
     * The last target presentation timestamp (PTS) we requested. If we never requested a time(stamp) then this
     * value is null
     */
    #previousTargetPTS: null | number = null;

    /**
     * The number of threads to use for decoding
     */
    #threadCount = 8;

    /**
     * The NVDEC decoder used instead of the software decoder, or null
     */
    #nvidiaDecoderName: string | null = null;

    /**
     * The index of the video stream in the demuxer
     */
    #streamIndex = 0;

    /**
     * The number of packets we've read from the demuxer to complete the frame query
     * @private
     */
    #packetReadCount = 0;

    /**
     * The number of times we've recursively read packets from the demuxer to complete the frame query
     * @private
     */
    #recursiveReadCount = 0;

    /**
     * Encoder/Decoder construction is async, so it can't be put in a regular constructor.
     * Use and await this method to generate an extractor.
     */
    static async create(args: ExtractorArgs): Promise<FFmpegExtractor> {
        const extractor = new FFmpegExtractor();
        try {
            await extractor.init(args);
        }
        catch (error) {
            await extractor.dispose();
            throw error;
        }
        return extractor;
    }

    static prepareNvidiaDecoding(): Promise<boolean> {
        return native.prepareCudaDevice();
    }

    async init({
        inputFileOrUrl,
        threadCount = 8,
        outputPixelFormat = 'rgba',
        useNvidiaDecoderIfAvailable = false,
        frameUploadSocket,
        decodeAhead,
    }: ExtractorArgs): Promise<void> {
        this.#threadCount = threadCount;
        this.#demuxer = /^https?:\/\//i.test(inputFileOrUrl)
            ? await this.#openUrl(inputFileOrUrl)
            : await this.#openFile(inputFileOrUrl);
        VERBOSE && console.log('demuxer creation succeeded.');
        this.#streamIndex = this.#demuxer.streams.findIndex(stream => stream.codecpar.codec_type === STREAM_TYPE_VIDEO);

        if (this.#streamIndex === -1) {
            throw new Error(`File has no ${STREAM_TYPE_VIDEO} stream!`);
        }
        const stream = this.#demuxer.streams[this.#streamIndex];
        if (useNvidiaDecoderIfAvailable) {
            this.#nvidiaDecoderName = await openNvidiaDecoder(this.#demuxer, this.#streamIndex);
        }
        const decoderPixelFormat = this.#nvidiaDecoderName
            ? NVIDIA_DECODER_PIXEL_FORMATS[stream.codecpar.format]
            : stream.codecpar.format;
        this.#hardwareBytesPerPixel = BYTES_PER_PIXEL[decoderPixelFormat] ?? DEFAULT_BYTES_PER_PIXEL;
        const decodeAheadLimits = decodeAhead ?? this.#nvidiaDecoderName !== null;
        if (decodeAheadLimits) {
            this.#decodeAhead = new DecodeAhead({
                produce: () => this.#decodeBatch(),
                discard: batch => this.#releaseBatch(batch),
                ...(typeof decodeAheadLimits === 'object' && decodeAheadLimits),
            });
        }
        if (frameUploadSocket && this.#nvidiaDecoderName && decoderPixelFormat === 'nv12' && native.frameRing) {
            try {
                this.#frameRing = native.frameRing({ socket: frameUploadSocket, width: this.width, height: this.height });
                return;
            }
            catch (e) {
                console.warn(`Frames are not uploaded to the GPU: ${e.message}`);
            }
        }
        if (outputPixelFormat === 'original' && !ORIGINAL_PIXEL_FORMAT_CONVERSIONS[decoderPixelFormat]) {
            return;
        }
        this.#filterer = await createFilter({
            stream,
            decoderPixelFormat,
            outputPixelFormat: ORIGINAL_PIXEL_FORMAT_CONVERSIONS[decoderPixelFormat] ?? 'rgba',
        });
    }

    #closeDecoder(decoder: Decoder) {
        const closing = decoder.close().finally(() => {
            this.#closingDecoders = this.#closingDecoders.filter(c => c !== closing);
        });
        this.#closingDecoders.push(closing);
    }

    #retireFrames(frames: Frame[]) {
        this.#retiredFrames.push(...frames);
    }

    #releaseRetiredFrames() {
        const inUse = new Set<Frame>([
            ...(this.#filteredFramesPacket ?? []).flat(),
            ...this.#frames,
            ...(this.#prefiltered ?? []),
            ...(this.#decodeAhead?.batches ?? []).flatMap(batch => [...batch.frames, ...batch.filtered]),
        ]);
        const stillInUse: Frame[] = [];
        for (const frame of new Set(this.#retiredFrames)) {
            if (inUse.has(frame)) {
                stillInUse.push(frame);
            }
            else {
                frame.release();
            }
        }
        this.#retiredFrames = stillInUse;
    }

    async #filterFrames(frames: Frame[]): Promise<Frame[]> {
        if (!this.#filterer) {
            return [...frames];
        }
        const filteredResult = await this.#filterer.filter([{ name: 'in0:v', frames }]);
        return filteredResult.flatMap(r => r.frames);
    }

    async #decodeBatch(): Promise<DecodedBatch> {
        const { packet, frames } = await this._getNextPacketAndDecodeFrames();
        const filtered = frames.length === 0 ? [] : await this.#filterFrames(frames);
        if (this.#filterer) {
            frames.forEach(frame => frame.release());
        }
        return {
            packet,
            frames,
            filtered,
            frameCount: filtered.length,
            bytes: filtered.reduce((sum, frame) => sum + this.#frameBytes(frame), 0),
            end: packet === null && frames.length === 0,
        };
    }

    #frameBytes(frame: Frame) {
        const bytesPerPixel = frame.format === 'cuda'
            ? this.#hardwareBytesPerPixel
            : BYTES_PER_PIXEL[frame.format] ?? DEFAULT_BYTES_PER_PIXEL;
        return frame.width * frame.height * bytesPerPixel;
    }

    #releaseBatch(batch: DecodedBatch) {
        batch.frames.forEach(frame => frame.release());
        batch.filtered.forEach(frame => frame.release());
    }

    async #nextBatch(): Promise<{ packet: null | Packet; frames: Frame[]; filtered: Frame[] | null; }> {
        if (!this.#decodeAhead) {
            return { ...await this._getNextPacketAndDecodeFrames(), filtered: null };
        }
        return this.#decodeAhead.take();
    }

    async #readNextBatch() {
        ({ packet: this.#packet, frames: this.#frames, filtered: this.#prefiltered } = await this.#nextBatch());
    }

    get decodeAheadStats(): DecodeAheadStats | null {
        return this.#decodeAhead?.stats ?? null;
    }

    get uploadsFrames(): boolean {
        return this.#frameRing !== null;
    }

    async frameAtTime(targetTime: number): Promise<CpuFrame | GpuFrame | null> {
        const frame = await this._getFrameAtPts(Math.round(this._timeToPTS(targetTime)));
        if (!frame) {
            return null;
        }
        const description = {
            width: frame.width,
            height: frame.height,
            best_effort_timestamp: frame.best_effort_timestamp,
            color_primaries: frame.color_primaries,
            color_trc: frame.color_trc,
            colorspace: frame.colorspace,
            color_range: frame.color_range,
        };
        if (!this.#frameRing) {
            return {
                memory: 'cpu',
                data: frame.data,
                linesize: frame.linesize,
                format: frame.format,
                ...description,
            };
        }
        return {
            memory: 'gpu',
            handle: await this.#frameRing.upload(frame),
            format: 'rgba',
            ...description,
        };
    }

    async #restartDecoder() {
        if (this.#decoder) {
            await this.#decoder.reset();
            this.#decoderDrained = false;
            return;
        }
        this.#decoder = createDecoder({
            demuxer: this.#demuxer as Demuxer,
            streamIndex: this.#streamIndex,
            threadCount: this.#threadCount,
            nvidiaDecoderName: this.#nvidiaDecoderName,
            hardwareFrames: this.#frameRing !== null,
        });
    }

    get duration(): number {
        // Non-A/V streams (timed-text, data) can carry durations unrelated to playback;
        // taking the max over them would inflate the reported duration.
        const maxStreamsDuration = Math.max(...this.#demuxer.streams
            .filter(s => s.codecpar.codec_type === STREAM_TYPE_VIDEO || s.codecpar.codec_type === STREAM_TYPE_AUDIO)
            .map(s => {
                const time_base = s.time_base;
                return s.duration * time_base[0] / time_base[1];
            }));
        // Webm stores it in Segment.Info.Duration
        return maxStreamsDuration || (this.ptsToTime(this.#demuxer.duration) / 1000);
    }

    /**
     * Width in pixels
     */
    get width(): number {
        return this.#demuxer.streams[this.#streamIndex].codecpar.width;
    }

    /**
     * Height in pixels
     */
    get height(): number {
        return this.#demuxer.streams[this.#streamIndex].codecpar.height;
    }

    /**
     * Get the decoded Frame for a given time in seconds
     * @param targetTime
     */
    async getFrameAtTime(targetTime: number): Promise<Frame> {
        VERBOSE && console.log(`getFrameAtTime time(s)=${targetTime}`);
        const targetPts = Math.round(this._timeToPTS(targetTime));
        return this._getFrameAtPts(targetPts);
    }

    /**
     * Get imageData for a given time in seconds
     * @param targetTime
     */
    async getImageDataAtTime(targetTime: number, rgbaBufferTarget?: Uint8ClampedArray): Promise<ImageData> {
        const targetPts = Math.round(this._timeToPTS(targetTime));
        VERBOSE && console.log('targetTime', targetTime, '-> targetPts', targetPts);
        const frame = await this._getFrameAtPts(targetPts);
        if (!frame) {
            VERBOSE && console.log('no frame found');
            return null;
        }

        if (rgbaBufferTarget) {
            FFmpegExtractor._setFrameDataToRGBABufferTarget(frame, rgbaBufferTarget);
        }

        return {
            width: frame.width,
            height: frame.height,
            frame,
        };
    }

    /**
     * Get the presentation timestamp (PTS) for a given time in seconds
     */
    _timeToPTS(time: number) {
        const time_base = this.#demuxer.streams[this.#streamIndex].time_base;
        return time * time_base[1] / time_base[0];
    }

    /**
     * Get the time in seconds from a given presentation timestamp (PTS)
     */
    ptsToTime(pts: number) {
        const time_base = this.#demuxer.streams[this.#streamIndex].time_base;
        return pts * time_base[0] / time_base[1];
    }

    get packetReadCount() {
        return this.#packetReadCount;
    }

    /**
     * Get the frame at the given presentation timestamp (PTS)
     * @param targetPTS - the target presentation timestamp (PTS) we want to retrieve
     * @param SeekPTSOffset - the offset to use when seeking to the targetPTS. This is used when we have trouble finding
     * the targetPTS. We use it to further move away from the requested PTS to find a frame. The allows use to read
     * additional packets and find a frame that is closer to the targetPTS.
     */
    async _getFrameAtPts(targetPTS: number, SeekPTSOffset = 0): Promise<Frame> {
        const frame = await this.#findFrameAtPts(targetPTS, SeekPTSOffset);
        this.#decodeAhead?.start();
        return frame;
    }

    async #findFrameAtPts(targetPTS: number, SeekPTSOffset: number): Promise<Frame> {
        VERBOSE && console.log('_getFrameAtPts', targetPTS, 'seekPTSOffset', SeekPTSOffset, 'duration', this.duration);
        this.#releaseRetiredFrames();
        this.#packetReadCount = 0;

        // seek and create a decoder when retrieving a frame for the first time or when seeking backwards
        // we have to create a new decoder when seeking backwards as the decoder can only process frames in
        // chronological order.
        // RE_SEEK_DELTA: sometimes, we are looking for a frame so far ahead that it's better to drop everything and seek.
        // Example: when we got a frame a 0 and request a frame at t = 30s just after, we don't want to start reading all packets
        // until 30s.
        const RE_SEEK_THRESHOLD = 3; // 3 seconds - typically we have keyframes at shorter intervals
        const hasFrameWithinThreshold = this.#filteredFramesPacket.flat().some(frame => {
            return this.ptsToTime(Math.abs(targetPTS - (frame as Frame).pts)) < RE_SEEK_THRESHOLD;
        });
        VERBOSE && console.log('hasPreviousTargetPTS:', this.#previousTargetPTS === null, ', targetPTS is smaller:', this.#previousTargetPTS > targetPTS, ', has frame within threshold:', hasFrameWithinThreshold);
        if (this.#previousTargetPTS === null || this.#previousTargetPTS > targetPTS || !hasFrameWithinThreshold) {
            VERBOSE && console.log(`Seeking to ${targetPTS + SeekPTSOffset}`);

            await this.#decodeAhead?.stop();
            await this.#demuxer.seek({
                stream_index: 0, // even though we specify the stream index, it still seeks all streams
                timestamp: targetPTS + SeekPTSOffset,
                any: false,
            });
            await this.#restartDecoder();
            this.#retireFrames(this.#frames);
            this.#retireFrames(this.#filteredFramesPacket.flat() as Frame[]);
            this.#retireFrames(this.#prefiltered ?? []);
            this.#packet = null;
            this.#frames = [];
            this.#prefiltered = null;
            this.#previousTargetPTS = targetPTS;
            this.#filteredFramesPacket = [];
        }

        let filteredFrames = null;
        let closestFramePTS = -1;
        let outputFrame = null;

        // If we have previously filtered frames, get the frame closest to our targetPTS
        if (this.#filteredFramesPacket.length > 0) {
            const closestFrame = this.#filteredFramesPacket
                .flat()
                .find(f => (f as Frame).pts <= targetPTS) as Frame;

            if (closestFrame) {
                const nextFrame = this.#filteredFramesPacket
                    .flat()
                    .find(f => (f as Frame).pts > closestFrame.pts) as Frame;

                VERBOSE && console.log('returning previously filtered frame with pts', (closestFrame as Frame).pts);
                closestFramePTS = (closestFrame as Frame).pts;
                outputFrame = closestFrame;

                if ((nextFrame && nextFrame.pts > targetPTS) || (closestFramePTS === targetPTS)) {
                    // We have a next frame, so we know the frame being displayed at targetPTS is the previous one,
                    // which corresponds to outputFrame.
                    this.#previousTargetPTS = targetPTS;
                    return outputFrame;
                }
            }
        }

        // This is the first time we're decoding frames. Get the first packet and decode it.
        if (!this.#packet && this.#frames.length === 0) {
            await this.#readNextBatch();
            this.#packetReadCount++;
        }
        // Read packets until we have a frame which is closest to targetPTS
        while ((this.#packet || this.#frames.length !== 0) && closestFramePTS < targetPTS) {
            VERBOSE && console.log('packet si:', this.#packet?.stream_index, 'pts:', this.#packet?.pts, 'frames:', this.#frames?.length);
            VERBOSE && console.log('frames', this.#frames?.length, 'frames.pts:', JSON.stringify(this.#frames?.map(f => f.pts)), '-> target.pts:', targetPTS);

            // packet contains frames
            if (this.#frames.length !== 0) {
                // filter the frames
                filteredFrames = this.#prefiltered ? [...this.#prefiltered] : await this.#filterFrames(this.#frames);
                this.#retireFrames(this.#frames);
                VERBOSE && console.log('filteredFrames', filteredFrames.length, 'filteredFrames.pts:', JSON.stringify(filteredFrames.map(f => f.pts)), '-> target.pts:', targetPTS);

                // get the closest frame to our target presentation timestamp (PTS)
                // The decoder returns packet frames as follows: [1000, 2000, 3000, 4000]
                // If we're looking for a frame at 0, we want to return the frame at 1000
                // If we're looking for a frame at 2500, we want to return the frame at 2000
                const closestFrame = (this.#packetReadCount === 1 && filteredFrames[0].pts > targetPTS)
                    ? filteredFrames[0]
                    : filteredFrames.reverse().find(f => f.pts <= targetPTS);

                // The packet contains frames, but all of them have PTS larger than our a targetPTS (we looked too far)
                if (!closestFrame) {
                    this.#retireFrames(filteredFrames);
                    return outputFrame;
                }

                // store the filtered packet frames for later reuse
                this.#filteredFramesPacket.unshift(filteredFrames);
                if (this.#filteredFramesPacket.length > 2) {
                    this.#retireFrames(this.#filteredFramesPacket.pop());
                }

                closestFramePTS = closestFrame?.pts;
                VERBOSE && console.log('closestFramePTS', closestFramePTS, 'targetPTS', targetPTS);
                if (!outputFrame || closestFramePTS <= targetPTS) {
                    VERBOSE && console.log('assigning outputFrame', closestFrame?.pts);
                    this.#previousTargetPTS = targetPTS;
                    outputFrame = closestFrame;
                }
                else {
                    // break out of the loop if we've found the closest frame (and ensure we don't move to the next
                    // packet by calling _getNextPacketAndDecodeFrames again) as this risks us getting a frame that is
                    // after our targetPTS
                    VERBOSE && console.log('breaking');
                    break;
                }
            }
            // get the next packet and frames
            this.#retireFrames(this.#prefiltered ?? []);
            await this.#readNextBatch();

            // keep track of how many packets we've read
            this.#packetReadCount++;
        }

        // we read through all the available packets and frames, but we still don't have a frame. This can happen
        // when our targetPTS is to close to the end of the video. In this case, we'll try to seek further away from
        // the end of the video and try again. We've set up a MAX_RECURSION to prevent an infinite loop.
        if (!outputFrame) {
            if (MAX_RECURSION < this.#recursiveReadCount) {
                throw Error('No matching frame found');
            }
            const TIME_OFFSET = 0.1; // time offset in seconds
            const PTSOffset = this._timeToPTS(TIME_OFFSET);
            this.#recursiveReadCount++;
            outputFrame = await this._getFrameAtPts(targetPTS, SeekPTSOffset - PTSOffset);
            if (outputFrame) {
                this.#recursiveReadCount = 0;
            }
        }
        VERBOSE && console.log('read', this.packetReadCount, 'packets');

        return outputFrame;
    }

    /**
     * Get the next packet from the video stream and decode it into frames. Each frame has a presentation time stamp
     * (PTS). If we've reached the end of the stream and no more packets are available, we'll extract the last frames
     * from the decoder.
     */
    async _getNextPacketAndDecodeFrames() {
        const packet = await this._getNextVideoStreamPacket();
        VERBOSE && console.log('packet pts:', packet?.pts);

        // extract frames from the packet
        let decodedFrames = null;
        const canDecode = this.#decoder && !this.#decoderDrained;
        if (packet !== null && canDecode) {
            decodedFrames = await this.#decoder.decode(packet as Packet);
            VERBOSE && console.log('decodedFrames', decodedFrames.frames.length, decodedFrames.frames.map(f => f.pts));
        }
        // we've reached the end of the stream
        else {
            if (canDecode) {
                VERBOSE && console.log('getting the last frames from the decoder');
                decodedFrames = await this.#decoder.flush();
                this.#decoderDrained = true;
            }
            else {
                // we don't have a decoder, so we can't decode any more frames
                VERBOSE && console.log('no more frames to decode');
            }
        }

        let frames = [];
        if (decodedFrames && decodedFrames.frames.length !== 0) {
            frames = decodedFrames.frames;
        }
        VERBOSE && console.log(`returning ${frames.length} decoded frames`);

        return { packet, frames };
    }

    async _getNextVideoStreamPacket(): Promise<null | Packet> {
        VERBOSE && console.log('_getNextVideoStreamPacket');

        let packet = await this.#demuxer.read();
        while (packet && packet.stream_index !== this.#streamIndex) {
            packet = await this.#demuxer.read();
            if (packet === null) {
                VERBOSE && console.log('no more packets');
                return null;
            }
        }
        VERBOSE && console.log('returning packet', !!packet, 'pts', packet?.pts, 'si', packet?.stream_index);
        return packet as Packet;
    }

    static _setFrameDataToRGBABufferTarget(frame: Frame, rgbaBufferTarget: Uint8ClampedArray) {
        const sourceLineSize = frame.linesize as unknown as number;
        // frame.data can contain multiple "planes" in other colorspaces, but in rgba, there is just one "plane", so
        // our data is in frame.data[0]
        const pixels = frame.data[0] as Uint8Array;
        const width = frame.width;
        const height = frame.height;

        // libav creates larger buffers because it makes their internal code simpler.
        // we have to trim a part at the right of each pixel row.

        for (let i = 0; i < height; i++) {
            const sourceStart = i * sourceLineSize;
            const sourceEnd = sourceStart + width * RGBA_PIXEL_SIZE;
            const sourceData = pixels.subarray(sourceStart, sourceEnd);
            const targetOffset = i * width * RGBA_PIXEL_SIZE;
            rgbaBufferTarget.set(sourceData, targetOffset);
        }
    }

    #openFile(path: string): Promise<Demuxer> {
        return native.demuxer(path.startsWith('file:') ? path : `file:${path}`);
    }

    async #openUrl(url: string): Promise<Demuxer> {
        try {
            return await native.demuxer(`cache:${url}`, HTTP_INPUT_OPTIONS);
        }
        catch (error) {
            VERBOSE && console.log(`cannot read ${url} directly, downloading it`, error);
        }
        this.#downloadedVideo = new DownloadVideoURL(url);
        await this.#downloadedVideo.download();
        return this.#openFile(this.#downloadedVideo.filepath);
    }

    async dispose() {
        await this.#decodeAhead?.stop();
        this.#decodeAhead = null;
        if (this.#decoder) {
            this.#closeDecoder(this.#decoder);
            this.#decoder = null;
        }
        this.#frameRing?.close();
        this.#frameRing = null;
        await Promise.all(this.#closingDecoders);
        this.#demuxer?.forceClose();
        this.#downloadedVideo?.clear();
        this.#downloadedVideo = null;
        this.#filterer = null;
        this.#retireFrames(this.#frames);
        this.#retireFrames((this.#filteredFramesPacket ?? []).flat());
        this.#retireFrames(this.#prefiltered ?? []);
        this.#filteredFramesPacket = undefined;
        this.#frames = [];
        this.#prefiltered = null;
        this.#releaseRetiredFrames();
        this.#packet = null;
        this.#previousTargetPTS = null;
        this.#streamIndex = 0;
    }
}
