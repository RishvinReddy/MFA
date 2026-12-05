/**
 * Converts recorded MediaRecorder audio blobs into mono 16-bit PCM RIFF/WAVE.
 */
export async function blobsToWavBlob(chunks: Blob[]): Promise<Blob> {
  const mime = chunks[0]?.type || 'audio/webm';
  const rawBlob = new Blob(chunks, { type: mime });
  const arrayBuffer = await rawBlob.arrayBuffer();

  const AudioCtx = window.AudioContext || (window as any).webkitAudioContext;
  const audioContext = new AudioCtx();
  try {
    const audioBuffer = await audioContext.decodeAudioData(arrayBuffer);
    const numSamples = audioBuffer.length;
    const channelData: Float32Array[] = [];
    for (let ch = 0; ch < audioBuffer.numberOfChannels; ch++) {
      channelData.push(audioBuffer.getChannelData(ch));
    }

    const wavLength = 44 + numSamples * 2;
    const buffer = new ArrayBuffer(wavLength);
    const view = new DataView(buffer);
    let pos = 0;

    const writeU16 = (v: number) => {
      view.setUint16(pos, v, true);
      pos += 2;
    };
    const writeU32 = (v: number) => {
      view.setUint32(pos, v, true);
      pos += 4;
    };
    const writeAscii = (s: string) => {
      for (let i = 0; i < s.length; i++) {
        view.setUint8(pos++, s.charCodeAt(i));
      }
    };

    writeAscii('RIFF');
    writeU32(wavLength - 8);
    writeAscii('WAVE');
    writeAscii('fmt ');
    writeU32(16); // PCM chunk size
    writeU16(1); // PCM format
    writeU16(1); // Mono
    writeU32(audioBuffer.sampleRate);
    writeU32(audioBuffer.sampleRate * 2);
    writeU16(2);
    writeU16(16);
    writeAscii('data');
    writeU32(numSamples * 2);

    for (let i = 0; i < numSamples; i++) {
      let mixed = 0;
      for (let ch = 0; ch < channelData.length; ch++) {
        mixed += channelData[ch][i];
      }
      mixed /= channelData.length;
      const clamped = Math.max(-1, Math.min(1, mixed));
      const int16 = clamped < 0 ? clamped * 0x8000 : clamped * 0x7fff;
      view.setInt16(pos, int16, true);
      pos += 2;
    }

    return new Blob([buffer], { type: 'audio/wav' });
  } finally {
    await audioContext.close().catch(() => {});
  }
}
