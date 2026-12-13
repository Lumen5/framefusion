import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createWriteStream, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { fileURLToPath } from 'node:url';

const REQUIRED_LIBRARIES = [
    'libavcodec.a',
    'libavdevice.a',
    'libavfilter.a',
    'libavformat.a',
    'libavutil.a',
    'libcrypto.a',
    'libssl.a',
    'libswresample.a',
    'libswscale.a',
];
const SUPPORTED_TARGETS = ['linux-x64', 'linux-arm64', 'darwin-arm64'];

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const recipeDir = path.join(rootDir, 'ffmpeg');
const targetDir = path.join(rootDir, 'deps', 'ffmpeg');
const stampFile = path.join(targetDir, '.ffmpeg-id');
const pkg = JSON.parse(readFileSync(path.join(rootDir, 'package.json'), 'utf8'));

const listFiles = dir => readdirSync(dir, { withFileTypes: true })
    .flatMap(entry => {
        const fullPath = path.join(dir, entry.name);
        return entry.isDirectory() ? listFiles(fullPath) : [fullPath];
    })
    .sort();

const recipeId = () => {
    const hash = createHash('sha256');
    for (const file of listFiles(recipeDir)) {
        hash.update(path.relative(recipeDir, file).split(path.sep).join('/'));
        hash.update('\0');
        hash.update(readFileSync(file));
        hash.update('\0');
    }
    return hash.digest('hex').slice(0, 16);
};

const target = () => {
    const name = `${process.platform}-${process.arch}`;
    if (!SUPPORTED_TARGETS.includes(name)) {
        throw new Error(`FFmpeg static libraries are not available for ${name}.`);
    }
    return name;
};

const assetName = () => `ffmpeg-${recipeId()}-${target()}.tar.gz`;

const releaseUrl = () => {
    const repository = pkg.repository.url.replace(/\.git$/, '');
    return `${repository}/releases/download/${pkg.version}/${assetName()}`;
};

const hasLibraries = () => REQUIRED_LIBRARIES.every(lib => existsSync(path.join(targetDir, 'lib', lib)));

const isInstalled = () => hasLibraries() && existsSync(stampFile) && readFileSync(stampFile, 'utf8').trim() === recipeId();

const download = async(url, destination) => {
    const response = await fetch(url);
    if (!response.ok) {
        throw new Error(`Failed to download ${url}: ${response.status} ${response.statusText}`);
    }
    await pipeline(Readable.fromWeb(response.body), createWriteStream(destination));
};

const installFromRelease = async() => {
    const url = releaseUrl();
    const workDir = mkdtempSync(path.join(tmpdir(), 'framefusion-ffmpeg-'));
    const archive = path.join(workDir, assetName());
    try {
        console.log(`Downloading FFmpeg static libraries from ${url}`);
        await download(url, archive);
        rmSync(targetDir, { recursive: true, force: true });
        mkdirSync(targetDir, { recursive: true });
        execFileSync('tar', ['-xzf', archive, '-C', targetDir], { stdio: 'inherit' });
    }
    finally {
        rmSync(workDir, { recursive: true, force: true });
    }
};

const installFromSource = () => {
    rmSync(targetDir, { recursive: true, force: true });
    execFileSync('bash', [path.join(recipeDir, 'build.sh'), targetDir], { stdio: 'inherit' });
};

const install = async() => {
    if (isInstalled()) {
        console.log(`FFmpeg static libraries already present in ${targetDir}.`);
        return;
    }

    target();
    if (process.env.FRAMEFUSION_FFMPEG_FROM_SOURCE) {
        installFromSource();
    }
    else {
        try {
            await installFromRelease();
        }
        catch (error) {
            console.log(`${error.message}. Building FFmpeg from source.`);
            installFromSource();
        }
    }

    if (!hasLibraries()) {
        throw new Error(`FFmpeg static libraries are incomplete in ${targetDir}.`);
    }
    writeFileSync(stampFile, `${recipeId()}\n`);
    console.log(`FFmpeg static libraries installed in ${targetDir}.`);
};

const pack = outputDir => {
    if (!isInstalled()) {
        throw new Error(`FFmpeg static libraries for recipe ${recipeId()} are not installed in ${targetDir}.`);
    }
    mkdirSync(outputDir, { recursive: true });
    const archive = path.join(path.resolve(outputDir), assetName());
    execFileSync('tar', ['-czf', archive, '-C', targetDir, 'include', 'lib'], { stdio: 'inherit' });
    console.log(archive);
};

const [command, argument] = process.argv.slice(2);
const commands = {
    install: () => install(),
    'from-source': () => {
        process.env.FRAMEFUSION_FFMPEG_FROM_SOURCE = '1';
        return install();
    },
    pack: () => pack(argument ?? '.'),
    id: () => console.log(recipeId()),
};

Promise.resolve()
    .then(() => {
        const run = commands[command ?? 'install'];
        if (!run) {
            throw new Error(`Unknown command ${command}. Expected one of: ${Object.keys(commands).join(', ')}.`);
        }
        return run();
    })
    .catch(error => {
        console.error(error);
        process.exit(1);
    });
