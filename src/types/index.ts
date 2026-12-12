export type ImageData = {
    width: number;
    height: number;
    frame: Frame;
};

export type Frame = {
    data: Array<Buffer>;
    linesize: number[];
    width: number;
    height: number;
    format: string;
    best_effort_timestamp?: number | bigint;
    color_primaries?: string;
    color_trc?: string;
    colorspace?: string;
    color_range?: string;
};

export type FrameColor = {
    primaries?: string;
    transfer?: string;
    matrix?: string;
    range?: string;
};

export type CpuFrame = Frame & {
    memory: 'cpu';
};

export type GpuFrameFormat = 'nv12' | 'rgba';

export type GpuFrame = {
    memory: 'gpu';
    handle: number;
    width: number;
    height: number;
    format: GpuFrameFormat;
    best_effort_timestamp?: number | bigint;
    color_primaries?: string;
    color_trc?: string;
    colorspace?: string;
    color_range?: string;
};
