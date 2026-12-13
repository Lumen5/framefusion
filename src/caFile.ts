import { createHash } from 'crypto';
import fs from 'fs';
import os from 'os';
import path from 'path';
import tls from 'tls';

let caFile: string | undefined;

export const nodeCaFile = (): string => {
    if (caFile) {
        return caFile;
    }
    const pem = tls.rootCertificates.join('\n');
    const hash = createHash('sha256').update(pem).digest('hex').slice(0, 16);
    const file = path.join(os.tmpdir(), `framefusion-ca-${hash}.pem`);
    if (!fs.existsSync(file)) {
        const partial = `${file}.${process.pid}`;
        fs.writeFileSync(partial, pem);
        fs.renameSync(partial, file);
    }
    caFile = file;
    return caFile;
};
