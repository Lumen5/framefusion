import bindings from 'bindings';

export type Rational = [number, number];

export interface CodecPar {
    codec_type: string;
    name: string;
    format: string | null;
    width: number;
    height: number;
    color_range: string;
    color_space: string;
}

export interface Stream {
    time_base: Rational;
    duration: number | null;
    sample_aspect_ratio: Rational;
    codecpar: CodecPar;
}

export interface Packet {
    pts: number | null;
    stream_index: number;
}

export interface Frame {
    pts: number | null;
    best_effort_timestamp: number | null;
    width: number;
    height: number;
    format: string | null;
    linesize: number[];
    data: Buffer[];
    color_range: string;
    color_primaries: string;
    color_trc: string;
    colorspace: string;
    release(): void;
}

export interface Demuxer {
    streams: Stream[];
    duration: number;
    read(): Promise<Packet | null>;
    seek(options: { stream_index: number; timestamp: number; any?: boolean; }): Promise<null>;
    forceClose(): void;
}

export interface DecodedFrames {
    frames: Frame[];
}

export interface Decoder {
    decode(packet: Packet | Packet[]): Promise<DecodedFrames>;
    flush(): Promise<DecodedFrames>;
    reset(): Promise<void>;
    close(): Promise<void>;
}

export type DecoderOptions = {
    width?: number;
    height?: number;
    pix_fmt?: string | null;
    thread_count?: number;
    hardware_frames?: boolean;
    keep_decoders?: number;
} & ({ name: string; } | { demuxer: Demuxer; stream_index: number; name?: string; });

export interface FilterInputParams {
    name: string;
    width: number;
    height: number;
    pixelFormat: string;
    timeBase: Rational;
    pixelAspect: Rational;
    colorSpace?: string;
    colorRange?: string;
}

export interface FilterOutputParams {
    name: string;
    pixelFormat?: string;
}

export interface FiltererOptions {
    filterType: 'video';
    inputParams: FilterInputParams[];
    outputParams: FilterOutputParams[];
    filterSpec: string;
}

export interface NamedFrames {
    name: string;
    frames: Frame[];
}

export interface Filterer {
    filter(inputs: NamedFrames[]): Promise<NamedFrames[]>;
}

export interface FrameRingOptions {
    socket: string;
    width: number;
    height: number;
    keep?: number;
}

export interface FrameRing {
    upload(frame: Frame): Promise<number>;
    close(): void;
}

interface NativeBinding {
    demuxer(url: string, options?: Record<string, string | number>): Promise<Demuxer>;
    decoder(options: DecoderOptions): Decoder;
    filterer(options: FiltererOptions): Promise<Filterer>;
    prepareCudaDevice(): Promise<boolean>;
    releaseGpuResources(): void;
    frameRing?(options: FrameRingOptions): FrameRing;
}

const native: NativeBinding = bindings('framefusion');

export default native;
