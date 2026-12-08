import { execFileSync } from 'node:child_process';
import { createWriteStream, existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { fileURLToPath } from 'node:url';

const FFMPEG_STATIC_REPO = 'Lumen5/ffmpeg-static';
const FFMPEG_STATIC_COMMIT = '2ee07d986c0226df5021cabdd23d26715143b960';
const REQUIRED_LIBRARIES = [
    'libavcodec.a',
    'libavdevice.a',
    'libavfilter.a',
    'libavformat.a',
    'libavutil.a',
    'libpostproc.a',
    'libswresample.a',
    'libswscale.a',
];

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const targetDir = path.join(rootDir, 'deps', 'ffmpeg');

const platformDirectory = () => {
    const { platform, arch } = process;
    if (platform === 'linux' && arch === 'x64') {
        return 'linux/amd64';
    }
    if (platform === 'linux' && arch === 'arm64') {
        return 'linux/arm64';
    }
    if (platform === 'darwin' && arch === 'arm64') {
        return 'darwin/arm64';
    }
    throw new Error(`FFmpeg static libraries are not available for ${platform}/${arch}.`);
};

const isInstalled = () => REQUIRED_LIBRARIES.every(lib => existsSync(path.join(targetDir, 'lib', lib)));

const download = async(url, destination) => {
    const response = await fetch(url);
    if (!response.ok) {
        throw new Error(`Failed to download ${url}: ${response.status} ${response.statusText}`);
    }
    await pipeline(Readable.fromWeb(response.body), createWriteStream(destination));
};

const install = async() => {
    if (isInstalled()) {
        console.log(`FFmpeg static libraries already present in ${targetDir}.`);
        return;
    }

    const platformDir = platformDirectory();
    const archiveRoot = `ffmpeg-static-${FFMPEG_STATIC_COMMIT}`;
    const url = `https://github.com/${FFMPEG_STATIC_REPO}/archive/${FFMPEG_STATIC_COMMIT}.tar.gz`;
    const workDir = mkdtempSync(path.join(tmpdir(), 'framefusion-ffmpeg-'));
    const archive = path.join(workDir, 'ffmpeg-static.tar.gz');

    try {
        console.log(`Downloading FFmpeg static libraries (${platformDir}) from ${url}`);
        await download(url, archive);

        rmSync(targetDir, { recursive: true, force: true });
        mkdirSync(targetDir, { recursive: true });
        execFileSync('tar', [
            '-xzf', archive,
            '-C', targetDir,
            '--strip-components=4',
            `${archiveRoot}/output/${platformDir}`,
        ], { stdio: 'inherit' });
    }
    finally {
        rmSync(workDir, { recursive: true, force: true });
    }

    if (!isInstalled()) {
        throw new Error(`FFmpeg static libraries are incomplete in ${targetDir}.`);
    }
    console.log(`FFmpeg static libraries installed in ${targetDir}.`);
};

install().catch(error => {
    console.error(error);
    process.exit(1);
});
