import { describe, it, expect } from 'vitest';
import { configureGpuResourceReuse, createExtractor, prepareNvidiaDecoding, releaseGpuResources } from '../framefusion';

describe('createExtractor', () => {
    it('opens a video and hands out its frames', async() => {
        // Arrange
        const extractor = await createExtractor({
            inputFileOrUrl: './test/samples/bbb-smaller.mp4',
            outputPixelFormat: 'original',
        });

        // Act
        const frame = await extractor.frameAtTime(1);

        // Assert
        expect([extractor.width, extractor.height]).toEqual([frame.width, frame.height]);
        expect(extractor.duration).toBeGreaterThan(1);
        expect(extractor.uploadsFrames).toBe(false);
        expect(frame.memory).toBe('cpu');

        // Cleanup
        await extractor.dispose();
    });
});

describe('prepareNvidiaDecoding', () => {
    it('prepares NVIDIA decoding in the background and tells whether it is available', async() => {
        // Act
        const preparing = prepareNvidiaDecoding();
        const available = await preparing;

        // Assert
        expect(preparing).toBeInstanceOf(Promise);
        expect(typeof available).toBe('boolean');
    });
});

describe('GPU resource reuse', () => {
    const frameAt = async(time: number) => {
        const extractor = await createExtractor({
            inputFileOrUrl: './test/samples/bbb-smaller.mp4',
            outputPixelFormat: 'original',
            useNvidiaDecoderIfAvailable: true,
        });
        const frame = await extractor.frameAtTime(time);
        const planes = frame.memory === 'cpu' ? frame.data.map(plane => Buffer.from(plane)) : [];
        await extractor.dispose();
        return planes;
    };

    it('decodes the same frame after the kept GPU resources are released', async() => {
        // Arrange
        const before = await frameAt(1);

        // Act
        releaseGpuResources();
        const after = await frameAt(1);

        // Assert
        expect(after.length).toBe(before.length);
        after.forEach((plane, i) => expect(plane.equals(before[i])).toBe(true));
    });

    it('decodes the same frame with GPU resource reuse turned off', async() => {
        // Arrange
        const reused = await frameAt(1);

        // Act
        configureGpuResourceReuse({ decoders: 0, frameRings: 0 });
        const fresh = await frameAt(1);

        // Assert
        expect(fresh.length).toBe(reused.length);
        fresh.forEach((plane, i) => expect(plane.equals(reused[i])).toBe(true));

        // Cleanup
        configureGpuResourceReuse({ decoders: 2, frameRings: 2 });
    });
});
