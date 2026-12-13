import http from 'http';
import path from 'path';
import fs from 'fs';
import type { AddressInfo } from 'net';
import {
    afterEach,
    describe,
    expect,
    it,
    vi
} from 'vitest';
import { FFmpegExtractor } from '../src/backends/ffmpeg';
import { DownloadVideoURL } from '../src/DownloadVideoURL';

const SAMPLES_DIR = './test/samples';

interface VideoServer {
    url(name: string): string;
    close(): void;
}

const startVideoServer = async(supportsRanges: boolean): Promise<VideoServer> => {
    const server = http.createServer((request, response) => {
        const file = path.join(SAMPLES_DIR, path.basename(request.url));
        if (!fs.existsSync(file)) {
            response.writeHead(404);
            response.end();
            return;
        }
        const size = fs.statSync(file).size;
        const range = supportsRanges ? /bytes=(\d+)-(\d*)/.exec(request.headers.range ?? '') : null;
        const start = range ? Number(range[1]) : 0;
        const end = range?.[2] ? Number(range[2]) : size - 1;
        response.writeHead(range ? 206 : 200, {
            'Content-Type': 'video/mp4',
            'Content-Length': end - start + 1,
            ...(range ? { 'Accept-Ranges': 'bytes', 'Content-Range': `bytes ${start}-${end}/${size}` } : {}),
        });
        fs.createReadStream(file, { start, end }).pipe(response);
    });
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address() as AddressInfo;
    return {
        url: name => `http://127.0.0.1:${port}/${name}`,
        close: () => {
            server.closeAllConnections();
            server.close();
        },
    };
};

const framesAtTimes = async(extractor: FFmpegExtractor, times: number[]) => {
    const frames = [];
    for (const time of times) {
        const frame = await extractor.getFrameAtTime(time);
        frames.push({ pts: frame.pts, data: Buffer.concat(frame.data) });
    }
    return frames;
};

describe('http input', () => {
    let server: VideoServer;

    afterEach(() => {
        vi.restoreAllMocks();
        server?.close();
    });

    it('decodes an mp4 with moov at the end from a server with range requests without downloading it', async() => {
        // Arrange
        server = await startVideoServer(true);
        const download = vi.spyOn(DownloadVideoURL.prototype, 'download');
        const times = [0, 2.5, 4.9, 0.5, 3];
        const local = await FFmpegExtractor.create({ inputFileOrUrl: `${SAMPLES_DIR}/bbb-smaller.mp4` });
        const expected = await framesAtTimes(local, times);
        await local.dispose();

        // Act
        const remote = await FFmpegExtractor.create({ inputFileOrUrl: server.url('bbb-smaller.mp4') });
        const frames = await framesAtTimes(remote, times);

        // Assert
        expect(download).not.toHaveBeenCalled();
        expect(frames.map(frame => frame.pts)).toEqual(expected.map(frame => frame.pts));
        frames.forEach((frame, i) => expect(frame.data.equals(expected[i].data)).toBe(true));

        // Cleanup
        await remote.dispose();
    });

    it('decodes a faststart mp4 from a server without range requests without downloading it', async() => {
        // Arrange
        server = await startVideoServer(false);
        const download = vi.spyOn(DownloadVideoURL.prototype, 'download');
        const times = [0, 2.5, 4.9, 0.5, 3];
        const local = await FFmpegExtractor.create({ inputFileOrUrl: `${SAMPLES_DIR}/bbb-smaller-faststart.mp4` });
        const expected = await framesAtTimes(local, times);
        await local.dispose();

        // Act
        const remote = await FFmpegExtractor.create({ inputFileOrUrl: server.url('bbb-smaller-faststart.mp4') });
        const frames = await framesAtTimes(remote, times);

        // Assert
        expect(download).not.toHaveBeenCalled();
        expect(frames.map(frame => frame.pts)).toEqual(expected.map(frame => frame.pts));
        frames.forEach((frame, i) => expect(frame.data.equals(expected[i].data)).toBe(true));

        // Cleanup
        await remote.dispose();
    });

    it('downloads an mp4 with moov at the end when the server does not support range requests', async() => {
        // Arrange
        server = await startVideoServer(false);
        const download = vi.spyOn(DownloadVideoURL.prototype, 'download');
        const clear = vi.spyOn(DownloadVideoURL.prototype, 'clear');
        const times = [0, 2.5, 4.9, 0.5];
        const local = await FFmpegExtractor.create({ inputFileOrUrl: `${SAMPLES_DIR}/bbb-smaller.mp4` });
        const expected = await framesAtTimes(local, times);
        await local.dispose();

        // Act
        const remote = await FFmpegExtractor.create({ inputFileOrUrl: server.url('bbb-smaller.mp4') });
        const frames = await framesAtTimes(remote, times);
        await remote.dispose();

        // Assert
        expect(download).toHaveBeenCalledOnce();
        expect(clear).toHaveBeenCalledOnce();
        expect(frames.map(frame => frame.pts)).toEqual(expected.map(frame => frame.pts));
    });

    it('removes the downloaded file when the video cannot be fetched', async() => {
        // Arrange
        server = await startVideoServer(true);
        const clear = vi.spyOn(DownloadVideoURL.prototype, 'clear');

        // Act
        const create = FFmpegExtractor.create({ inputFileOrUrl: server.url('missing.mp4') });

        // Assert
        await expect(create).rejects.toThrow('status: 404');
        expect(clear).toHaveBeenCalledOnce();
    });
});
