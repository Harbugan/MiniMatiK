/**
 * MiniMatik — Deterministic 16-bit PCM WAV Encoder & Decoder
 *
 * Pure, DOM-free leaf module (zero internal imports).
 * Encodes stereo/mono Float32 PCM buffers into standards-compliant RIFF/WAVE
 * 16-bit signed little-endian PCM (44.1 kHz default) and parses WAV headers/data
 * for lossless fallback archiving and deterministic automated verification.
 */

export const WAV_DEFAULT_SAMPLE_RATE = 44100;
export const WAV_BITS_PER_SAMPLE = 16;

function writeAscii(view, offset, str) {
  for (let i = 0; i < str.length; i++) {
    view.setUint8(offset + i, str.charCodeAt(i) & 0xff);
  }
}

function readAscii(view, offset, len) {
  let out = '';
  for (let i = 0; i < len; i++) {
    out += String.fromCharCode(view.getUint8(offset + i));
  }
  return out;
}

function floatToInt16(sample) {
  if (!Number.isFinite(sample)) return 0;
  const clamped = Math.max(-1, Math.min(1, sample));
  return clamped < 0 ? Math.round(clamped * 32768) : Math.round(clamped * 32767);
}

/**
 * Encodes multi-channel Float32Arrays into a valid RIFF/WAVE 16-bit PCM Uint8Array.
 */
export function encodeChannelsToWav16(channels, sampleRate = WAV_DEFAULT_SAMPLE_RATE) {
  if (!Array.isArray(channels) || channels.length === 0) {
    throw new Error('encodeChannelsToWav16 requires at least one channel.');
  }
  const numChannels = Math.min(2, channels.length);
  const safeSr = Number.isFinite(sampleRate) && sampleRate >= 8000
    ? Math.round(sampleRate)
    : WAV_DEFAULT_SAMPLE_RATE;

  const numFrames = channels[0]?.length || 0;
  const bytesPerSample = WAV_BITS_PER_SAMPLE / 8;
  const blockAlign = numChannels * bytesPerSample;
  const byteRate = safeSr * blockAlign;
  const dataByteLength = numFrames * blockAlign;
  const totalBytes = 44 + dataByteLength;

  const buffer = new ArrayBuffer(totalBytes);
  const view = new DataView(buffer);

  // RIFF header
  writeAscii(view, 0, 'RIFF');
  view.setUint32(4, 36 + dataByteLength, true);
  writeAscii(view, 8, 'WAVE');

  // fmt  chunk
  writeAscii(view, 12, 'fmt ');
  view.setUint32(16, 16, true); // PCM fmt chunk size
  view.setUint16(20, 1, true);  // AudioFormat = 1 (PCM)
  view.setUint16(22, numChannels, true);
  view.setUint32(24, safeSr, true);
  view.setUint32(28, byteRate, true);
  view.setUint16(32, blockAlign, true);
  view.setUint16(34, WAV_BITS_PER_SAMPLE, true);

  // data chunk
  writeAscii(view, 36, 'data');
  view.setUint32(40, dataByteLength, true);

  let offset = 44;
  if (numChannels === 1) {
    const ch0 = channels[0];
    for (let i = 0; i < numFrames; i++) {
      view.setInt16(offset, floatToInt16(ch0[i]), true);
      offset += 2;
    }
  } else {
    const left = channels[0];
    const right = channels[1] || channels[0];
    for (let i = 0; i < numFrames; i++) {
      view.setInt16(offset, floatToInt16(left[i]), true);
      view.setInt16(offset + 2, floatToInt16(right[i]), true);
      offset += 4;
    }
  }

  return new Uint8Array(buffer);
}

/**
 * Encodes stereo Float32Arrays (left, right) into 44.1 kHz / 16-bit stereo WAV.
 */
export function encodeStereoPcmToWav16(leftFloat, rightFloat, sampleRate = WAV_DEFAULT_SAMPLE_RATE) {
  const left = leftFloat instanceof Float32Array ? leftFloat : new Float32Array(leftFloat || 0);
  const right = rightFloat instanceof Float32Array
    ? rightFloat
    : (rightFloat ? new Float32Array(rightFloat) : left);
  return encodeChannelsToWav16([left, right], sampleRate);
}

/**
 * Encodes a Web Audio AudioBuffer (or compatible mock with getChannelData) into 16-bit PCM WAV.
 */
export function encodeAudioBufferToWav16(audioBuffer) {
  if (!audioBuffer || typeof audioBuffer.getChannelData !== 'function') {
    throw new Error('Invalid AudioBuffer for WAV encoding.');
  }
  const numCh = Math.max(1, Math.min(2, audioBuffer.numberOfChannels || 1));
  const channels = [];
  for (let c = 0; c < numCh; c++) {
    channels.push(audioBuffer.getChannelData(c));
  }
  return encodeChannelsToWav16(channels, audioBuffer.sampleRate || WAV_DEFAULT_SAMPLE_RATE);
}

/**
 * Parses a RIFF/WAVE 16-bit PCM header without allocating sample arrays.
 */
export function parseWavHeader(bytes) {
  const u8 = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  if (u8.byteLength < 44) {
    throw new Error('WAV data is truncated (fewer than 44 bytes).');
  }
  const view = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
  if (readAscii(view, 0, 4) !== 'RIFF' || readAscii(view, 8, 4) !== 'WAVE') {
    throw new Error('Invalid WAV header (missing RIFF/WAVE signature).');
  }

  let offset = 12;
  let audioFormat = null;
  let numChannels = null;
  let sampleRate = null;
  let bitsPerSample = null;
  let dataOffset = null;
  let dataByteLength = null;

  while (offset + 8 <= u8.byteLength) {
    const chunkId = readAscii(view, offset, 4);
    const chunkSize = view.getUint32(offset + 4, true);
    const chunkStart = offset + 8;

    if (chunkId === 'fmt ') {
      if (chunkStart + 16 > u8.byteLength) {
        throw new Error('Truncated WAV fmt chunk.');
      }
      audioFormat = view.getUint16(chunkStart, true);
      numChannels = view.getUint16(chunkStart + 2, true);
      sampleRate = view.getUint32(chunkStart + 4, true);
      bitsPerSample = view.getUint16(chunkStart + 14, true);
    } else if (chunkId === 'data') {
      dataOffset = chunkStart;
      dataByteLength = Math.min(chunkSize, u8.byteLength - chunkStart);
      break;
    }

    offset = chunkStart + chunkSize + (chunkSize & 1);
  }

  if (audioFormat !== 1 || !numChannels || !sampleRate || !bitsPerSample || dataOffset === null) {
    throw new Error('Unsupported or incomplete PCM WAV structure.');
  }

  const bytesPerFrame = numChannels * (bitsPerSample / 8);
  const numFrames = Math.floor(dataByteLength / bytesPerFrame);

  return {
    audioFormat,
    numChannels,
    sampleRate,
    bitsPerSample,
    dataOffset,
    dataByteLength,
    numFrames,
    durationSec: numFrames / sampleRate
  };
}

/**
 * Decodes a 16-bit PCM WAV Uint8Array into Float32 channel arrays (AudioBuffer-compatible shape).
 */
export function decodeWav16ToPcm(bytes) {
  const u8 = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  const header = parseWavHeader(u8);
  if (header.bitsPerSample !== 16) {
    throw new Error(`Expected 16-bit PCM WAV, received ${header.bitsPerSample}-bit.`);
  }

  const view = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
  const channels = Array.from({ length: header.numChannels }, () => new Float32Array(header.numFrames));

  let offset = header.dataOffset;
  for (let i = 0; i < header.numFrames; i++) {
    for (let c = 0; c < header.numChannels; c++) {
      const sampleInt = view.getInt16(offset, true);
      channels[c][i] = sampleInt < 0 ? sampleInt / 32768 : sampleInt / 32767;
      offset += 2;
    }
  }

  return {
    sampleRate: header.sampleRate,
    numberOfChannels: header.numChannels,
    length: header.numFrames,
    duration: header.durationSec,
    channels,
    getChannelData(ch) {
      return channels[ch];
    }
  };
}
