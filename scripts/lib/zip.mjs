/**
 * 极简 ZIP 读取器（零依赖，支持 store / deflate 两种压缩方式）。
 *
 * 为什么不用 unzip 命令或第三方库：
 *   - GitHub Actions 的 ubuntu runner 有 unzip，但 Windows 本地开发环境通常没有；
 *   - 不想为一个功能引入依赖。ZIP 的中央目录结构足够简单，自己解析更可控。
 *
 * 已知限制：不支持 ZIP64（>4GB 或 >65535 个条目），不支持加密压缩包。
 * 文件名按 UTF-8 解码；若压缩包由旧版 Windows 工具用 GBK 生成，中文名可能乱码，
 * 建议压缩时使用 UTF-8（macOS / 7-Zip / 现代 Windows 默认即是）。
 */

import { inflateRawSync } from "node:zlib";

const SIG_EOCD = 0x06054b50;
const SIG_CENTRAL = 0x02014b50;
const SIG_LOCAL = 0x04034b50;

export class ZipError extends Error {}

/**
 * @param {Buffer} buffer
 * @returns {Array<{ path: string, data: Buffer, isDirectory: boolean }>}
 */
export function readZip(buffer) {
  if (!Buffer.isBuffer(buffer)) throw new ZipError("readZip 需要 Buffer");
  if (buffer.length < 22) throw new ZipError("文件太小，不是有效的 ZIP");

  const eocdOffset = findEocd(buffer);
  if (eocdOffset < 0) throw new ZipError("找不到 ZIP 结束标记（EOCD），文件可能不是 ZIP 或已损坏");

  const entryCount = buffer.readUInt16LE(eocdOffset + 10);
  const centralOffset = buffer.readUInt32LE(eocdOffset + 16);

  if (entryCount === 0xffff || centralOffset === 0xffffffff) {
    throw new ZipError("检测到 ZIP64 格式，暂不支持。请用普通 ZIP（<4GB）重新打包");
  }

  const entries = [];
  let offset = centralOffset;

  for (let i = 0; i < entryCount; i += 1) {
    if (offset + 46 > buffer.length || buffer.readUInt32LE(offset) !== SIG_CENTRAL) {
      throw new ZipError(`中央目录第 ${i + 1} 项解析失败，ZIP 结构异常`);
    }

    const flags = buffer.readUInt16LE(offset + 8);
    const method = buffer.readUInt16LE(offset + 10);
    const compressedSize = buffer.readUInt32LE(offset + 20);
    const uncompressedSize = buffer.readUInt32LE(offset + 24);
    const nameLength = buffer.readUInt16LE(offset + 28);
    const extraLength = buffer.readUInt16LE(offset + 30);
    const commentLength = buffer.readUInt16LE(offset + 32);
    const localOffset = buffer.readUInt32LE(offset + 42);
    const nameBytes = buffer.subarray(offset + 46, offset + 46 + nameLength);

    if (flags & 0x1) {
      throw new ZipError("压缩包已加密，无法读取。请去掉密码后重新打包");
    }

    const name = decodeName(nameBytes);
    offset += 46 + nameLength + extraLength + commentLength;

    // 目录条目
    if (name.endsWith("/")) {
      entries.push({ path: name, data: Buffer.alloc(0), isDirectory: true });
      continue;
    }

    if (buffer.readUInt32LE(localOffset) !== SIG_LOCAL) {
      throw new ZipError(`本地文件头损坏：${name}`);
    }
    const localNameLength = buffer.readUInt16LE(localOffset + 26);
    const localExtraLength = buffer.readUInt16LE(localOffset + 28);
    const dataStart = localOffset + 30 + localNameLength + localExtraLength;
    const raw = buffer.subarray(dataStart, dataStart + compressedSize);

    let data;
    if (method === 0) {
      data = Buffer.from(raw);
    } else if (method === 8) {
      try {
        data = inflateRawSync(raw);
      } catch (error) {
        throw new ZipError(`解压失败：${name}（${error.message}）`);
      }
    } else {
      throw new ZipError(`不支持的压缩方式 ${method}：${name}（仅支持 store / deflate）`);
    }

    if (uncompressedSize && data.length !== uncompressedSize) {
      throw new ZipError(`解压后长度不符：${name}（预期 ${uncompressedSize}，实际 ${data.length}）`);
    }

    entries.push({ path: normalizeZipPath(name), data, isDirectory: false });
  }

  return entries;
}

function findEocd(buffer) {
  const minOffset = Math.max(0, buffer.length - 22 - 0xffff);
  for (let i = buffer.length - 22; i >= minOffset; i -= 1) {
    if (buffer.readUInt32LE(i) === SIG_EOCD) return i;
  }
  return -1;
}

function decodeName(bytes) {
  const utf8 = bytes.toString("utf8");
  // 若出现替换字符，说明不是 UTF-8，退化为 latin1（至少不会丢字节）
  return utf8.includes("\uFFFD") ? bytes.toString("latin1") : utf8;
}

function normalizeZipPath(name) {
  return name
    .replace(/\\/g, "/")
    .replace(/^\.\//, "")
    .replace(/^\/+/, "");
}
