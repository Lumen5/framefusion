import { describe, it, expect, vi } from 'vitest';
import { FFmpegExtractor } from '../src/backends/ffmpeg';
import native from '../src/native';
import type { DecodedFrames, Decoder, DecoderOptions, Frame } from '../src/native';
import type { ExtractorArgs } from '../framefusion';

const FPS = 30;
const COUNT_TO_60 = './test/samples/countTo60.mp4';
const BBB = './test/samples/bbb-smaller.mp4';

const delay = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

const recordDecodedFrames = () => {
    const frames: Frame[] = [];
    const createDecoder = native.decoder;
    const record = async(decoding: Promise<DecodedFrames>) => {
        const decoded = await decoding;
        frames.push(...decoded.frames);
        return decoded;
    };
    const spy = vi.spyOn(native, 'decoder').mockImplementation((options: DecoderOptions): Decoder => {
        const decoder = createDecoder.call(native, options) as Decoder;
        return {
            decode: packet => record(decoder.decode(packet)),
            flush: () => record(decoder.flush()),
            reset: () => decoder.reset(),
            close: () => decoder.close(),
        };
    });
    return { frames, restore: () => spy.mockRestore() };
};

const decodeAt = async(args: ExtractorArgs, times: number[], workMs = 0) => {
    const extractor = await FFmpegExtractor.create(args);
    const frames = [];
    for (const time of times) {
        const rgba = new Uint8ClampedArray(extractor.width * extractor.height * 4);
        const imageData = await extractor.getImageDataAtTime(time, rgba);
        frames.push({ pts: imageData.frame.pts, rgba: Buffer.from(rgba.buffer) });
        await delay(workMs);
    }
    const stats = extractor.decodeAheadStats;
    await extractor.dispose();
    return { frames, stats };
};

describe('decode-ahead', () => {
    it('does not read ahead with software decoding by default', async() => {
        // Arrange
        const extractor = await FFmpegExtractor.create({ inputFileOrUrl: COUNT_TO_60 });

        // Act
        await extractor.getFrameAtTime(0);
        await extractor.getFrameAtTime(1 / FPS);

        // Assert
        expect(extractor.decodeAheadStats).toBeNull();

        // Cleanup
        await extractor.dispose();
    });

    it('serves sequential requests from frames decoded ahead', async() => {
        // Arrange
        const times = Array.from({ length: 60 }, (_, i) => i / FPS);

        // Act
        const reference = await decodeAt({ inputFileOrUrl: COUNT_TO_60 }, times);
        const ahead = await decodeAt({ inputFileOrUrl: COUNT_TO_60, decodeAhead: true }, times, 5);

        // Assert
        expect(ahead.frames.map(f => f.pts)).toEqual(reference.frames.map(f => f.pts));
        ahead.frames.forEach((frame, i) => expect(frame.rgba.equals(reference.frames[i].rgba)).toBe(true));
        expect(ahead.stats.hits).toBeGreaterThan(50);
        expect(ahead.stats.hits).toBeGreaterThan(ahead.stats.waits);
    });

    it('returns the same frames as without decode-ahead across backward and far seeks', async() => {
        // Arrange
        const times = [0, 0.04, 0.08, 0.12, 8, 8.04, 8.08, 2, 2.04, 1, 1.04, 9.5, 0.5];

        // Act
        const reference = await decodeAt({ inputFileOrUrl: BBB }, times);
        const ahead = await decodeAt({ inputFileOrUrl: BBB, decodeAhead: true }, times, 2);

        // Assert
        expect(ahead.frames.map(f => f.pts)).toEqual(reference.frames.map(f => f.pts));
        ahead.frames.forEach((frame, i) => expect(frame.rgba.equals(reference.frames[i].rgba)).toBe(true));
    });

    it('decodes up to the end of the stream and then seeks back', async() => {
        // Arrange
        const extractor = await FFmpegExtractor.create({ inputFileOrUrl: COUNT_TO_60, decodeAhead: { maxFrames: 4 } });

        // Act
        const frameIndexes = [];
        for (let i = 0; i < 62; i++) {
            const frame = await extractor.getFrameAtTime(i / FPS);
            frameIndexes.push(Math.floor(extractor.ptsToTime(frame.pts) * FPS));
            await delay(1);
        }
        const afterSeekBack = await extractor.getFrameAtTime(0.5);

        // Assert
        expect(frameIndexes).toEqual([...Array.from({ length: 60 }, (_, i) => i), 59, 59]);
        expect(Math.round(extractor.ptsToTime(afterSeekBack.pts) * FPS)).toBe(15);

        // Cleanup
        await extractor.dispose();
    });

    it('never queues more frames than maxFrames', async() => {
        // Arrange
        const extractor = await FFmpegExtractor.create({
            inputFileOrUrl: BBB,
            outputPixelFormat: 'original',
            decodeAhead: { maxFrames: 3 },
        });
        let maxQueued = 0;

        // Act
        for (let i = 0; i < 40; i++) {
            await extractor.getFrameAtTime(i / 24);
            await delay(3);
            maxQueued = Math.max(maxQueued, extractor.decodeAheadStats.queuedFrames);
        }

        // Assert
        expect(maxQueued).toBeGreaterThan(0);
        expect(maxQueued).toBeLessThanOrEqual(3);
        expect(extractor.decodeAheadStats.depth).toBeLessThanOrEqual(3);

        // Cleanup
        await extractor.dispose();
    });

    it('releases frames decoded ahead when seeking backward', async() => {
        // Arrange
        const decoded = recordDecodedFrames();
        const extractor = await FFmpegExtractor.create({
            inputFileOrUrl: BBB,
            outputPixelFormat: 'original',
            decodeAhead: true,
        });
        for (let i = 24; i < 48; i++) {
            await extractor.getFrameAtTime(i / 24);
            await delay(3);
        }
        const decodedBeforeSeek = [...decoded.frames];

        // Act
        await extractor.getFrameAtTime(0);
        await extractor.getFrameAtTime(1 / 24);

        // Assert
        expect(decodedBeforeSeek.length).toBeGreaterThan(24);
        expect(decodedBeforeSeek.filter(frame => frame.data.length !== 0)).toEqual([]);

        // Cleanup
        decoded.restore();
        await extractor.dispose();
    });

    it('stops reading ahead and releases every frame on dispose', async() => {
        // Arrange
        const decoded = recordDecodedFrames();
        const extractor = await FFmpegExtractor.create({
            inputFileOrUrl: BBB,
            outputPixelFormat: 'original',
            decodeAhead: true,
        });
        await extractor.getFrameAtTime(1);
        await extractor.getFrameAtTime(1 + 1 / 24);

        // Act
        await extractor.dispose();
        await delay(20);

        // Assert
        expect(decoded.frames.length).toBeGreaterThan(0);
        expect(decoded.frames.filter(frame => frame.data.length !== 0)).toEqual([]);

        // Cleanup
        decoded.restore();
    });
});
