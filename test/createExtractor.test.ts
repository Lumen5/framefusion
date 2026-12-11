import { describe, it, expect } from 'vitest';
import { createExtractor, prepareNvidiaDecoding } from '../framefusion';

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
