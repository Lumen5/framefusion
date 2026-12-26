import {
    describe,
    it,
    expect,
    afterAll,
    beforeAll,
    vi
} from 'vitest';
import { toMatchImageSnapshot } from 'jest-image-snapshot';
import { createCanvas, createImageData } from 'canvas';
import httpServer from 'http-server';
import { FFmpegExtractor } from '../src/backends/ffmpeg';
import native from '../src/native';
import type { Frame } from '../src/native';

declare global {
    // eslint-disable-next-line @typescript-eslint/no-namespace
    namespace jest {
        interface Matchers<R> {
            toMatchImageSnapshot(): R;
        }
    }
}

expect.extend({ toMatchImageSnapshot });

const FPS = 30.0;
const TEST_SERVER_PORT = 4242;
const TEST_VIDEO = './test/samples/bbb10m.mp4';
const TEST_VIDEO_COUNT_0_TO_179 = './test/samples/count0To179.mp4';
const TEST_VIDEO_LOW_FRAMERATE = './test/samples/bbb-low-fps.mp4';

describe('FrameFusion', () => {
    let server;

    beforeAll(async() => {
        server = httpServer.createServer();
        await new Promise<void>(resolve => {
            server.listen({
                port: TEST_SERVER_PORT,
            }, () => {
                console.log(`Server running on port ${TEST_SERVER_PORT}`);
                resolve();
            });
        });
    });

    afterAll(() => {
        server.close();
    });

    it('can get dimensions', async() => {
        // Arrange
        const extractor = await FFmpegExtractor.create({
            inputFileOrUrl: 'https://storage.googleapis.com/lumen5-prod-images/countTo60.mp4',
        });

        // Act and Assert
        expect(extractor.width).to.equal(24);
        expect(extractor.height).to.equal(24);

        // Cleanup
        await extractor.dispose();
    });

    it('can get duration from mp4', async() => {
        // Arrange
        const extractor = await FFmpegExtractor.create({
            inputFileOrUrl: 'https://storage.googleapis.com/lumen5-prod-images/countTo60.mp4',
        });

        // Act and Assert
        expect(extractor.duration).to.equal(2);

        // Cleanup
        await extractor.dispose();
    });

    it('can get duration from webm', async() => {
        // Arrange
        const extractor = await FFmpegExtractor.create({
            inputFileOrUrl: 'https://storage.googleapis.com/lumen5-prod-video/anita-6uTzyZtNRKztypC.webm',
        });

        // Act and Assert
        expect(extractor.duration).to.equal(115.248);

        // Cleanup
        await extractor.dispose();
    });

    it('can get duration when audio stream is longer than video stream', async() => {
        // Arrange
        const extractor = await FFmpegExtractor.create({
            inputFileOrUrl: 'https://storage.googleapis.com/lumen5-prod-video/fixed_tmpRjwSJC.mp4',
        });

        // Act
        expect(extractor.duration).to.equal(12.92);

        // Cleanup
        await extractor.dispose();
    });

    it('ignores non-AV streams when computing duration', async() => {
        const FIXTURE_AV_DURATION_S = 2;

        // Arrange
        const extractor = await FFmpegExtractor.create({
            inputFileOrUrl: './test/samples/three-streams-with-long-subtitle.mp4',
        });

        // Act
        const duration = extractor.duration;

        // Assert
        expect(duration).to.equal(FIXTURE_AV_DURATION_S);

        // Cleanup
        await extractor.dispose();
    });

    it('only reads a few packets to get the next frame after a seek', async() => {
        const extractor = await FFmpegExtractor.create({
            inputFileOrUrl: 'https://storage.googleapis.com/lumen5-prod-video/mvc-4k-new-orleans-a053c0340725rv-112014WA74Rf.mp4',
        });

        const offset = 1.0 * FPS;
        for (let i = offset; i < offset + 10; i++) {
            const time = i / FPS;
            await extractor.getFrameAtTime(time);

            // for the first frame query we have to find the closest PTS and read several packets to get the closest
            // frame, after that we should only have to read a few packets
            if (i > offset + 2) {
                expect(extractor.packetReadCount).to.equal(1);
            }
        }

        // Cleanup
        await extractor.dispose();
    });

    it('Only reads a few packets when getting frames which are far apart', async() => {
        // Arrange
        const extractor = await FFmpegExtractor.create({
            inputFileOrUrl: 'https://storage.googleapis.com/lumen5-prod-video/mvc-4k-new-orleans-a053c0340725rv-112014WA74Rf.mp4',
        });

        // Act & assert
        await extractor.getFrameAtTime(0);
        expect(extractor.packetReadCount).to.be.below(15);

        await extractor.getFrameAtTime(20);
        expect(extractor.packetReadCount).to.be.below(15);

        await extractor.getFrameAtTime(0);
        expect(extractor.packetReadCount).to.be.below(15);

        // Cleanup
        await extractor.dispose();
    });


    it('can identify video stream index', async() => {
        // Arrange
        const extractor = await FFmpegExtractor.create({
            inputFileOrUrl: './test/samples/audio-is-stream0-video-is-stream1.mp4',
            threadCount: 8,
        });

        // Act and Assert
        for (let i = 0; i < 10; i++) {
            const frame = await extractor.getFrameAtTime(i / FPS);
            expect(Math.floor(extractor.ptsToTime(frame.pts) * FPS)).to.equal(i);
        }

        // Cleanup
        await extractor.dispose();
    });

    it('can get frame from vp8 encoded webm with alpha', async() => {
        // Arrange
        const extractor = await FFmpegExtractor.create({
            inputFileOrUrl: './test/samples/vp8-webm-with-alpha.webm',
            threadCount: 8,
        });

        // Act and Assert
        const rgbaFrameBuffer = new Uint8ClampedArray(extractor.width * extractor.height * 4);
        const imageData = await extractor.getImageDataAtTime(100, rgbaFrameBuffer);
        const canvasImageData = createImageData(rgbaFrameBuffer, imageData.width, imageData.height);

        const canvas = createCanvas(imageData.width, imageData.height);
        const ctx = canvas.getContext('2d', { alpha: true });

        ctx.putImageData(canvasImageData, 0, 0);
        expect(canvas.toBuffer('image/png')).toMatchImageSnapshot();

        // Cleanup
        await extractor.dispose();
    });

    it('can get frame from vp9 encoded webm with alpha', async() => {
        // Arrange
        const extractor = await FFmpegExtractor.create({
            inputFileOrUrl: './test/samples/vp9-webm-with-alpha.webm',
            threadCount: 8,
        });

        // Act and Assert
        const rgbaFrameBuffer = new Uint8ClampedArray(extractor.width * extractor.height * 4);
        const imageData = await extractor.getImageDataAtTime(100, rgbaFrameBuffer);
        const canvasImageData = createImageData(rgbaFrameBuffer, imageData.width, imageData.height);

        const canvas = createCanvas(imageData.width, imageData.height);
        const ctx = canvas.getContext('2d', { alpha: true });

        ctx.putImageData(canvasImageData, 0, 0);
        expect(canvas.toBuffer('image/png')).toMatchImageSnapshot();

        // Cleanup
        await extractor.dispose();
    });

    it('can get first frame from vp9 encoded webm with alpha', async() => {
        // Arrange
        const extractor = await FFmpegExtractor.create({
            inputFileOrUrl: './test/samples/vp9-webm-with-alpha.webm',
            threadCount: 8,
        });

        // Act and Assert
        const rgbaFrameBuffer = new Uint8ClampedArray(extractor.width * extractor.height * 4);
        const imageData = await extractor.getImageDataAtTime(0, rgbaFrameBuffer);
        const canvasImageData = createImageData(rgbaFrameBuffer, imageData.width, imageData.height);

        const canvas = createCanvas(imageData.width, imageData.height);
        const ctx = canvas.getContext('2d', { alpha: true });

        ctx.putImageData(canvasImageData, 0, 0);
        expect(canvas.toBuffer('image/png')).toMatchImageSnapshot();

        // Cleanup
        await extractor.dispose();
    });

    it('can get the same frame multiple times', async() => {
        // When smaller increments are requested, the same frame can be returned multiple times. This happens when the
        // caller plays the video at a lower playback rate than the source video.

        // Arrange
        const extractor = await FFmpegExtractor.create({
            inputFileOrUrl: 'https://storage.googleapis.com/lumen5-prod-images/countTo60.mp4',
        });
        const times = [
            1.6,
            1.623077,
            1.646154,
            1.669231,
            1.692308,
            1.715384,
            1.738462,
            1.761538,
            1.784615,
            1.807693,
            1.830769,
            1.853846,
            1.876923,
        ];

        const rgbaFrameBuffer = new Uint8ClampedArray(extractor.width * extractor.height * 4);
        for (let i = 0; i < times.length; i++) {
            const imageData = await extractor.getImageDataAtTime(times[i], rgbaFrameBuffer);
            const canvasImageData = createImageData(rgbaFrameBuffer, imageData.width, imageData.height);
            if (!imageData) {
                throw new Error(`Failed to get image data for time ${times[i]}`);
            }
            const canvas = createCanvas(imageData.width, imageData.height);
            const ctx = canvas.getContext('2d');
            ctx.putImageData(canvasImageData, 0, 0);
            expect(canvas.toBuffer('image/png')).toMatchImageSnapshot();
        }

        // Cleanup
        await extractor.dispose();
    });

    it('can get the last frame multiple times', async() => {
        // Arrange
        const extractor = await FFmpegExtractor.create({
            inputFileOrUrl: 'https://storage.googleapis.com/lumen5-prod-images/countTo60.mp4',
        });
        const times = [
            1.98,
            1.99,
            2.0,
            2.01,
            2.02,
        ];

        const rgbaFrameBuffer = new Uint8ClampedArray(extractor.width * extractor.height * 4);
        for (let i = 0; i < times.length; i++) {
            const imageData = await extractor.getImageDataAtTime(times[i], rgbaFrameBuffer);
            if (!imageData) {
                throw new Error(`Failed to get image data for time ${times[i]}`);
            }
            const canvasImageData = createImageData(rgbaFrameBuffer, imageData.width, imageData.height);
            const canvas = createCanvas(imageData.width, imageData.height);
            const ctx = canvas.getContext('2d');
            ctx.putImageData(canvasImageData, 0, 0);
            expect(canvas.toBuffer('image/png')).toMatchImageSnapshot();
        }

        // Cleanup
        await extractor.dispose();
    });

    it('can get all frames', async() => {
        // Arrange
        const extractor = await FFmpegExtractor.create({
            inputFileOrUrl: 'https://storage.googleapis.com/lumen5-prod-images/countTo60.mp4',
        });

        // Act & assert
        for (let i = 0; i < 60; i++) {
            const frame = await extractor.getFrameAtTime(i / FPS);
            expect(Math.floor(extractor.ptsToTime(frame.pts) * FPS)).to.equal(i);
        }

        // Cleanup
        await extractor.dispose();
    });

    it('can get all frames (low framerate)', async() => {
        // Arrange
        const extractor = await FFmpegExtractor.create({
            inputFileOrUrl: TEST_VIDEO_LOW_FRAMERATE,
        });

        // Act & assert
        for (let i = 0; i < 5; i++) {
            const frame = await extractor.getFrameAtTime(i / FPS);
            expect(Math.floor(extractor.ptsToTime(frame.pts) * 30)).to.be.closeTo(i, 15);
        }

        // Cleanup
        await extractor.dispose();
    });

    it('can get frame towards to end when decoder is flushed', async() => {
        // Arrange
        const extractor = await FFmpegExtractor.create({
            inputFileOrUrl: 'https://storage.googleapis.com/lumen5-prod-video/fixed_tmpRjwSJC.mp4',
        });

        // Act
        await extractor.getFrameAtTime(12.866667);
        const frame = await extractor.getFrameAtTime(12.9);

        // Assert
        expect(frame).to.not.be.null;
        expect(frame.pts).to.equal(321000);

        // Cleanup
        await extractor.dispose();
    });

    it('can get frame towards to end when no packets are available', async() => {
        // Arrange
        const extractor = await FFmpegExtractor.create({
            inputFileOrUrl: 'https://storage.googleapis.com/lumen5-prod-video/fixed_tmpRjwSJC.mp4',
        });

        // Act
        const frame = await extractor.getFrameAtTime(12.9);

        // Assert
        expect(frame).to.not.be.null;
        expect(frame.pts).to.equal(321000);

        // Cleanup
        await extractor.dispose();
    });

    it('can get frames at random times (forward and backward)', async() => {
        // Arrange
        const extractor = await FFmpegExtractor.create({
            inputFileOrUrl: 'https://storage.googleapis.com/lumen5-prod-images/countTo60.mp4',
        });
        const times_to_get = [
            1, // forward to 31
            0, // backwards to 1
            1.5, // forward to 46
            0.5, // backward to 16
        ];
        const rgbaFrameBuffer = new Uint8ClampedArray(extractor.width * extractor.height * 4);

        // Act and Assert
        for (let i = 0; i < times_to_get.length; i++) {
            const imageData = await extractor.getImageDataAtTime(times_to_get[i], rgbaFrameBuffer);
            if (!imageData) {
                continue;
            }
            const canvasImageData = createImageData(rgbaFrameBuffer, imageData.width, imageData.height);
            const canvas = createCanvas(imageData.width, imageData.height);
            const ctx = canvas.getContext('2d');
            ctx.putImageData(canvasImageData, 0, 0);
            expect(canvas.toBuffer('image/png')).toMatchImageSnapshot();
        }

        // Cleanup
        await extractor.dispose();
    });

    it('can get frames when looping', async() => {
        const extractor = await FFmpegExtractor.create({
            inputFileOrUrl: 'https://media-share.lumen5.com/proxy-url/?url=https%3A%2F%2Fmedia.tenor.com%2F37odVJNnxHEAAAPo%2Fdominos-dominos-pizza.mp4',
        });

        const times = [0.012667, 1.212667, 1.246, 0.012666];
        for (let i = 0; i < times.length; i++) {
            const frame = await extractor.getFrameAtTime(times[i]);
            expect(Math.floor(extractor.ptsToTime(frame.pts))).to.equal(Math.floor(times[i]));
        }
    });

    it('can get the first 10 frames', async() => {
        // Arrange
        const extractor = await FFmpegExtractor.create({
            inputFileOrUrl: 'https://storage.googleapis.com/lumen5-prod-images/countTo60.mp4',
        });
        const rgbaFrameBuffer = new Uint8ClampedArray(extractor.width * extractor.height * 4);

        // Act & assert
        // ensure we render the 2nd frame properly - if we read the next packet we'll draw 3 instead of 2
        for (let i = 0; i < 10; i++) {
            const time = i / FPS;
            const imageData = await extractor.getImageDataAtTime(time, rgbaFrameBuffer);
            if (!imageData) {
                continue;
            }
            const canvasImageData = createImageData(rgbaFrameBuffer, imageData.width, imageData.height);
            const canvas = createCanvas(imageData.width, imageData.height);
            const ctx = canvas.getContext('2d');
            ctx.putImageData(canvasImageData, 0, 0);
            expect(canvas.toBuffer('image/png')).toMatchImageSnapshot();
        }

        // Cleanup
        await extractor.dispose();
    });

    it('can get the middle 10 frames', async() => {
        // Arrange
        // This test is pretty slow because our countTo60 video only has 1 I-frame. We have to run through all packets
        // to get the last ones.
        const extractor = await FFmpegExtractor.create({
            inputFileOrUrl: 'https://storage.googleapis.com/lumen5-prod-images/countTo60.mp4',
        });
        const rgbaFrameBuffer = new Uint8ClampedArray(extractor.width * extractor.height * 4);

        // Act & assert
        // ensure we render the last few frames properly - we have to flush the decoder to get the last few frames
        for (let i = 20; i < 30; i++) {
            const time = i / FPS;
            const imageData = await extractor.getImageDataAtTime(time, rgbaFrameBuffer);
            if (!imageData) {
                continue;
            }
            const canvasImageData = createImageData(rgbaFrameBuffer, imageData.width, imageData.height);
            const canvas = createCanvas(imageData.width, imageData.height);
            const ctx = canvas.getContext('2d');
            ctx.putImageData(canvasImageData, 0, 0);
            expect(canvas.toBuffer('image/png')).toMatchImageSnapshot();
        }

        // Cleanup
        await extractor.dispose();
    });

    it('should accurately generate frames when seeking to time that aligns with frame boundaries.', async() => {
        // Arrange
        // ffprobe -show_frames test/samples/count0To179.mp4 | grep pts
        // pts=30720
        // pts_time=2.000000
        // pts=31232
        // pts_time=2.033333
        // pts=31744
        // pts_time=2.066667
        // it should return 60, 61, 62 frames
        const extractor = await FFmpegExtractor.create({
            inputFileOrUrl: TEST_VIDEO_COUNT_0_TO_179,
        });
        const rgbaFrameBuffer = new Uint8ClampedArray(extractor.width * extractor.height * 4);

        // Act & assert
        for (const time of [2.0, 2.033333, 2.066667]) {
            const imageData = await extractor.getImageDataAtTime(time, rgbaFrameBuffer);
            if (!imageData) {
                continue;
            }
            const canvasImageData = createImageData(rgbaFrameBuffer, imageData.width, imageData.height);
            const canvas = createCanvas(imageData.width, imageData.height);
            const ctx = canvas.getContext('2d');
            ctx.putImageData(canvasImageData, 0, 0);
            expect(canvas.toBuffer('image/png')).toMatchImageSnapshot();
        }

        // Cleanup
        await extractor.dispose();
    });

    it('can get the last 10 frames', async() => {
        // Arrange
        // This test is pretty slow because our countTo60 video only has 1 I-frame. We have to run through all packets
        // to get the last ones.
        const extractor = await FFmpegExtractor.create({
            inputFileOrUrl: 'https://storage.googleapis.com/lumen5-prod-images/countTo60.mp4',
        });

        const rgbaFrameBuffer = new Uint8ClampedArray(extractor.width * extractor.height * 4);

        // Act & assert
        // ensure we render the last few frames properly - we have to flush the decoder to get the last few frames
        for (let i = 50; i < 60; i++) {
            const time = i / FPS;
            const imageData = await extractor.getImageDataAtTime(time, rgbaFrameBuffer);
            if (!imageData) {
                continue;
            }
            const canvasImageData = createImageData(rgbaFrameBuffer, imageData.width, imageData.height);
            const canvas = createCanvas(imageData.width, imageData.height);
            const ctx = canvas.getContext('2d');
            ctx.putImageData(canvasImageData, 0, 0);
            expect(canvas.toBuffer('image/png')).toMatchImageSnapshot();
        }

        // Cleanup
        await extractor.dispose();
    });

    it.each([
        './test/samples/bbb-smaller.mp4',
        './test/samples/vp8-webm-with-alpha.webm',
    ])('decodes the same frames with useNvidiaDecoderIfAvailable (%s)', async(inputFileOrUrl) => {
        const times = [0, 0.5, 2, 1, 5.3];
        const decode = async(useNvidiaDecoderIfAvailable: boolean) => {
            const extractor = await FFmpegExtractor.create({
                inputFileOrUrl,
                useNvidiaDecoderIfAvailable,
            });
            const frames = [];
            for (const time of times) {
                const rgba = new Uint8ClampedArray(extractor.width * extractor.height * 4);
                await extractor.getImageDataAtTime(time, rgba);
                frames.push(Buffer.from(rgba.buffer));
            }
            await extractor.dispose();
            return frames;
        };

        const softwareFrames = await decode(false);
        const nvidiaFrames = await decode(true);

        expect(nvidiaFrames.length).toBe(softwareFrames.length);
        nvidiaFrames.forEach((frame, i) => expect(frame.equals(softwareFrames[i])).toBe(true));
    });

    it('decodes the same frames when NVIDIA decoders are reused between videos', async() => {
        // Arrange
        const videos = [
            './test/samples/bbb-smaller.mp4',
            './test/samples/count0To179.mp4',
            './test/samples/bbb-smaller-faststart.mp4',
            './test/samples/bbb-low-fps.mp4',
            './test/samples/bbb-smaller.mp4',
        ];
        const decode = async(inputFileOrUrl: string, useNvidiaDecoderIfAvailable: boolean) => {
            const extractor = await FFmpegExtractor.create({ inputFileOrUrl, useNvidiaDecoderIfAvailable });
            const frames = [];
            for (const time of [0, 1.5, 0.5]) {
                const rgba = new Uint8ClampedArray(extractor.width * extractor.height * 4);
                await extractor.getImageDataAtTime(time, rgba);
                frames.push(Buffer.from(rgba.buffer));
            }
            await extractor.dispose();
            return frames;
        };
        const softwareFrames = [];
        for (const video of videos) {
            softwareFrames.push(await decode(video, false));
        }

        // Act
        const nvidiaFrames = [];
        for (const video of videos) {
            nvidiaFrames.push(await decode(video, true));
        }

        // Assert
        nvidiaFrames.forEach((frames, i) => {
            expect(frames.length).toBe(softwareFrames[i].length);
            frames.forEach((frame, j) => expect(frame.equals(softwareFrames[i][j])).toBe(true));
        });
    });

    it('decodes the same frames from videos opened side by side with reused NVIDIA decoders', async() => {
        // Arrange
        const videos = [
            './test/samples/bbb-smaller.mp4',
            './test/samples/bbb-low-fps.mp4',
            './test/samples/bbb-smaller-faststart.mp4',
        ];
        const decodeSideBySide = async(useNvidiaDecoderIfAvailable: boolean) => {
            const extractors = await Promise.all(videos.map(inputFileOrUrl => FFmpegExtractor.create({
                inputFileOrUrl,
                useNvidiaDecoderIfAvailable,
            })));
            const frames = await Promise.all(extractors.map(async extractor => {
                const rgba = new Uint8ClampedArray(extractor.width * extractor.height * 4);
                await extractor.getImageDataAtTime(2, rgba);
                return Buffer.from(rgba.buffer);
            }));
            await Promise.all(extractors.map(extractor => extractor.dispose()));
            return frames;
        };
        const softwareFrames = await decodeSideBySide(false);
        await decodeSideBySide(true);

        // Act
        const nvidiaFrames = await decodeSideBySide(true);

        // Assert
        nvidiaFrames.forEach((frame, i) => expect(frame.equals(softwareFrames[i])).toBe(true));
    });

    it('ignores keep_decoders for decoders that cannot keep themselves', async() => {
        // Arrange
        const demuxer = await native.demuxer(`file:${TEST_VIDEO_COUNT_0_TO_179}`);
        const streamIndex = demuxer.streams.findIndex(stream => stream.codecpar.codec_type === 'video');
        const decoder = native.decoder({ demuxer, stream_index: streamIndex, keep_decoders: 2 });

        // Act
        const { frames } = await decoder.decode(await demuxer.read());

        // Assert
        expect(Array.isArray(frames)).toBe(true);

        // Cleanup
        frames.forEach(frame => frame.release());
        await decoder.close();
        demuxer.forceClose();
    });

    it.each([
        ['./test/samples/bbb-smaller.mp4', 'yuv420p'],
        ['./test/samples/vp8-webm-with-alpha.webm', 'yuva420p'],
        ['./test/samples/vp9-webm-with-alpha.webm', 'yuva420p'],
    ])('returns decoder frames without conversion in original output mode (%s)', async(inputFileOrUrl, format) => {
        const toRgba = async(frame: Frame) => {
            const filterer = await native.filterer({
                filterType: 'video',
                inputParams: [{
                    name: 'in0:v',
                    width: frame.width,
                    height: frame.height,
                    pixelFormat: frame.format,
                    timeBase: [1, 1000],
                    pixelAspect: [1, 1],
                }],
                outputParams: [{ name: 'out0:v', pixelFormat: 'rgba' }],
                filterSpec: '[in0:v]format=rgba[out0:v]',
            });
            const [rgbaFrame] = (await filterer.filter([{ name: 'in0:v', frames: [frame] }]))[0].frames;
            const rgba = new Uint8ClampedArray(frame.width * frame.height * 4);
            FFmpegExtractor._setFrameDataToRGBABufferTarget(rgbaFrame, rgba);
            return Buffer.from(rgba.buffer);
        };
        const originalExtractor = await FFmpegExtractor.create({ inputFileOrUrl, outputPixelFormat: 'original' });
        const rgbaExtractor = await FFmpegExtractor.create({ inputFileOrUrl });

        for (const time of [0, 0.5, 1.2]) {
            const { frame } = await originalExtractor.getImageDataAtTime(time) as unknown as { frame: Frame; };
            const rgba = new Uint8ClampedArray(rgbaExtractor.width * rgbaExtractor.height * 4);
            await rgbaExtractor.getImageDataAtTime(time, rgba);

            const chromaRows = Math.ceil(frame.height / 2);
            const rows = [frame.height, chromaRows, chromaRows, frame.height].slice(0, frame.data.length);
            expect(frame.format).toBe(format);
            expect(frame.data.map(plane => plane.length)).toEqual(rows.map((r, i) => frame.linesize[i] * r));
            expect((await toRgba(frame)).equals(Buffer.from(rgba.buffer))).toBe(true);
        }

        await originalExtractor.dispose();
        await rgbaExtractor.dispose();
    });

    it('releases a returned frame on the next request after it leaves the cache', async() => {
        // Arrange
        const extractor = await FFmpegExtractor.create({ inputFileOrUrl: TEST_VIDEO, outputPixelFormat: 'original' });
        const { frame } = await extractor.getImageDataAtTime(0) as unknown as { frame: Frame; };

        // Act
        await extractor.getImageDataAtTime(5);
        const planesUntilNextRequest = frame.data.length;
        await extractor.getImageDataAtTime(5.1);

        // Assert
        expect(planesUntilNextRequest).toBe(3);
        expect(frame.data).toEqual([]);
        expect(frame.linesize).toEqual([]);

        // Cleanup
        await extractor.dispose();
    });

    it('releases frames that left the cache on every frame request, not only on image data requests', async() => {
        // Arrange
        const extractor = await FFmpegExtractor.create({ inputFileOrUrl: TEST_VIDEO, outputPixelFormat: 'original' });
        const { frame } = await extractor.getImageDataAtTime(0) as unknown as { frame: Frame; };
        await extractor._getFrameAtPts(Math.round(extractor._timeToPTS(5)));

        // Act
        await extractor._getFrameAtPts(Math.round(extractor._timeToPTS(5.1)));

        // Assert
        expect(frame.data).toEqual([]);

        // Cleanup
        await extractor.dispose();
    });

    it('keeps a returned frame while it is still cached', async() => {
        // Arrange
        const extractor = await FFmpegExtractor.create({ inputFileOrUrl: TEST_VIDEO, outputPixelFormat: 'original' });
        const { frame } = await extractor.getImageDataAtTime(1) as unknown as { frame: Frame; };

        // Act
        const { frame: again } = await extractor.getImageDataAtTime(1) as unknown as { frame: Frame; };
        await extractor.getImageDataAtTime(1 + 1 / FPS);

        // Assert
        expect(again).toBe(frame);
        expect(frame.data.length).toBe(3);

        // Cleanup
        await extractor.dispose();
    });

    it('releases every frame on dispose', async() => {
        // Arrange
        const extractor = await FFmpegExtractor.create({ inputFileOrUrl: TEST_VIDEO, outputPixelFormat: 'original' });
        const { frame } = await extractor.getImageDataAtTime(1) as unknown as { frame: Frame; };

        // Act
        await extractor.dispose();

        // Assert
        expect(frame.data).toEqual([]);
    });

    it('refuses to decode with a closed decoder', async() => {
        // Arrange
        const demuxer = await native.demuxer(`file:${TEST_VIDEO}`);
        const streamIndex = demuxer.streams.findIndex(stream => stream.codecpar.codec_type === 'video');
        const decoder = native.decoder({ demuxer, stream_index: streamIndex });
        await decoder.flush();

        // Act
        await decoder.close();

        // Assert
        expect(() => decoder.flush()).toThrow('Decoder is closed.');

        // Cleanup
        demuxer.forceClose();
    });

    it('prepares NVIDIA decoding in the background and tells whether it is available', async() => {
        // Arrange
        const prepare = FFmpegExtractor.prepareNvidiaDecoding;

        // Act
        const preparing = prepare();
        const available = await preparing;

        // Assert
        expect(preparing).toBeInstanceOf(Promise);
        expect(typeof available).toBe('boolean');
    });

    it('probes the NVIDIA decoder for a codec at most once per process', async() => {
        // Arrange
        const decoder = vi.spyOn(native, 'decoder');
        const create = () => FFmpegExtractor.create({
            inputFileOrUrl: './test/samples/bbb-smaller.mp4',
            useNvidiaDecoderIfAvailable: true,
            outputPixelFormat: 'original',
        });

        // Act
        const first = await create();
        const second = await create();

        // Assert
        const probes = decoder.mock.calls.filter(([options]) => options.name === 'h264_cuvid');
        expect(probes.length).toBeLessThanOrEqual(1);

        // Cleanup
        decoder.mockRestore();
        await first.dispose();
        await second.dispose();
    });

    it('keeps one decoder across backward and far seeks', async() => {
        // Arrange
        const extractor = await FFmpegExtractor.create({
            inputFileOrUrl: './test/samples/bbb-smaller.mp4',
        });
        const decoder = vi.spyOn(native, 'decoder');

        // Act
        await extractor.getFrameAtTime(0);
        await extractor.getFrameAtTime(8);
        await extractor.getFrameAtTime(2);
        await extractor.getFrameAtTime(1);

        // Assert
        expect(decoder).toHaveBeenCalledTimes(1);

        // Cleanup
        decoder.mockRestore();
        await extractor.dispose();
    });

    it('decodes the requested frame after resetting the decoder', async() => {
        // Arrange
        const extractor = await FFmpegExtractor.create({
            inputFileOrUrl: './test/samples/countTo60.mp4',
        });
        await extractor.getFrameAtTime(1.5);

        // Act
        const frame = await extractor.getFrameAtTime(0.5);

        // Assert
        expect(Math.round(extractor.ptsToTime(frame.pts) * 30)).toBe(15);

        // Cleanup
        await extractor.dispose();
    });

    it('decodes frames as usual when no frame upload layer listens on frameUploadSocket', async() => {
        // Arrange
        const extractor = await FFmpegExtractor.create({
            inputFileOrUrl: './test/samples/bbb-smaller.mp4',
            useNvidiaDecoderIfAvailable: true,
            outputPixelFormat: 'original',
            frameUploadSocket: '/nonexistent/frame-upload.sock',
        });
        const reference = await FFmpegExtractor.create({
            inputFileOrUrl: './test/samples/bbb-smaller.mp4',
            useNvidiaDecoderIfAvailable: true,
            outputPixelFormat: 'original',
        });

        // Act
        const frame = await extractor.frameAtTime(1);
        const referenceFrame = (await reference.getImageDataAtTime(1)).frame;

        // Assert
        expect(extractor.uploadsFrames).toBe(false);
        expect(frame.memory).toBe('cpu');
        expect(frame.format).toBe(referenceFrame.format);
        if (frame.memory === 'cpu') {
            frame.data.forEach((plane, i) => expect(plane.equals(referenceFrame.data[i])).toBe(true));
        }

        // Cleanup
        await extractor.dispose();
        await reference.dispose();
    });

    it('returns a decoded frame in CPU memory with its planes and colours', async() => {
        // Arrange
        const extractor = await FFmpegExtractor.create({
            inputFileOrUrl: './test/samples/bbb-smaller.mp4',
            outputPixelFormat: 'original',
        });
        const reference = await FFmpegExtractor.create({
            inputFileOrUrl: './test/samples/bbb-smaller.mp4',
            outputPixelFormat: 'original',
        });
        const referenceFrame = (await reference.getImageDataAtTime(1)).frame;

        // Act
        const frame = await extractor.frameAtTime(1);

        // Assert
        expect(frame).toEqual({
            memory: 'cpu',
            data: referenceFrame.data,
            linesize: referenceFrame.linesize,
            width: referenceFrame.width,
            height: referenceFrame.height,
            format: referenceFrame.format,
            best_effort_timestamp: referenceFrame.best_effort_timestamp,
            color_primaries: referenceFrame.color_primaries,
            color_trc: referenceFrame.color_trc,
            colorspace: referenceFrame.colorspace,
            color_range: referenceFrame.color_range,
        });

        // Cleanup
        await extractor.dispose();
        await reference.dispose();
    });

    it('returns the frames of an RGBA extractor in CPU memory as RGBA', async() => {
        // Arrange
        const extractor = await FFmpegExtractor.create({
            inputFileOrUrl: './test/samples/bbb-smaller.mp4',
        });

        // Act
        const frame = await extractor.frameAtTime(1);

        // Assert
        expect(frame.memory).toBe('cpu');
        expect(frame.format).toBe('rgba');

        // Cleanup
        await extractor.dispose();
    });

    // we want to skip this test in CI because it's slow
    // PERFORMANCE TEST - 158.568ms or 5.2856ms per frame
    it.skip('playback HD video', async() => {
        let duration = 0;
        const samples = 250;
        for (let i = 0; i < samples; i++) {
            // Arrange
            // here we make small currentTime increments, mimicking playback
            const extractor = await FFmpegExtractor.create({
                inputFileOrUrl: TEST_VIDEO,
            });

            // Act & assert
            const start = Date.now();
            for (let i = 0; i < 60; i++) {
                const time = i / FPS;
                await extractor.getFrameAtTime(time);
            }
            const end = Date.now();
            duration += end - start;

            // Cleanup
            await extractor.dispose();
        }
        const total_duration = duration / samples;
        const duration_per_frame = total_duration / FPS;
        console.log(`On average, it took ${total_duration}ms or ${duration_per_frame}ms per frame`);
    }, 100000);
});
