const MPEG1_RATES = [0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320]
const MPEG2_RATES = [0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160]
const SAMPLE_RATES = [44_100, 48_000, 32_000]

function frameAt(bytes: Uint8Array, at: number) {
  const [sync, flags, mode] = bytes.subarray(at, at + 3)
  if (sync !== 0xff || (flags & 0xe6) !== 0xe2) return null
  const version = (flags >> 3) & 3
  if (version === 1) return null
  const rate = (version === 3 ? MPEG1_RATES : MPEG2_RATES)[mode >> 4]
  const samplesPerSecond = SAMPLE_RATES[(mode >> 2) & 3] / (version === 3 ? 1 : version === 2 ? 2 : 4)
  if (!rate || !samplesPerSecond) return null
  const samplesPerFrame = version === 3 ? 1152 : 576
  const size = Math.floor(samplesPerFrame * rate * 125 / samplesPerSecond) + ((mode >> 1) & 1)
  return { size, seconds: samplesPerFrame / samplesPerSecond, samplesPerSecond }
}

/** Follow consecutive Layer III headers rather than trusting a sync-shaped byte in an ID3 or audio payload. */
export function completeMp3Frames(bytes: Uint8Array, maxSeconds = Infinity): { start: number; end: number; seconds: number } | undefined {
  const id3 = bytes[0] === 0x49 && bytes[1] === 0x44 && bytes[2] === 0x33 && bytes.length >= 10
  const size = id3 ? (((bytes[6] & 127) << 21) | ((bytes[7] & 127) << 14) | ((bytes[8] & 127) << 7) | (bytes[9] & 127)) : 0
  const first = id3 ? 10 + size + ((bytes[5] & 0x10) ? 10 : 0) : 0
  const limit = Math.min(bytes.length - 3, first + 32768)
  for (let start = first; start <= limit; start++) {
    const head = frameAt(bytes, start)
    if (!head) continue
    const next = frameAt(bytes, start + head.size)
    if (!next || next.samplesPerSecond !== head.samplesPerSecond) continue
    let end = start
    let seconds = 0
    for (;;) {
      const f = frameAt(bytes, end)
      if (!f || f.samplesPerSecond !== head.samplesPerSecond || end + f.size > bytes.length) break
      if (seconds > 0 && seconds + f.seconds > maxSeconds) break
      seconds += f.seconds
      end += f.size
    }
    if (seconds > 0) return { start, end, seconds }
  }
}
