/** 一段音檔（Blob）解成 16 kHz 單聲道的 16-bit PCM base64（聲音克隆與聲紋註冊共用） */
export async function toPcm16(blob: Blob): Promise<{ b64: string; seconds: number }> {
  const ab = await blob.arrayBuffer();
  const Ctx = window.AudioContext || (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
  const ac = new Ctx();
  const decoded = await ac.decodeAudioData(ab.slice(0));
  try {
    await ac.close();
  } catch {
    /* 舊版 WebView 沒有 close */
  }
  const len = Math.max(1, Math.ceil(decoded.duration * 16000));
  const off = new OfflineAudioContext(1, len, 16000);
  const src = off.createBufferSource();
  src.buffer = decoded;
  src.connect(off.destination);
  src.start();
  const out = await off.startRendering();
  const data = out.getChannelData(0);
  const bytes = new Uint8Array(data.length * 2);
  for (let i = 0; i < data.length; i++) {
    const s = Math.max(-1, Math.min(1, data[i]));
    const v = Math.round(s * 32767);
    bytes[i * 2] = v & 0xff;
    bytes[i * 2 + 1] = (v >> 8) & 0xff;
  }
  let bin = '';
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    bin += String.fromCharCode.apply(null, Array.from(bytes.subarray(i, i + chunk)));
  }
  return { b64: btoa(bin), seconds: decoded.duration };
}
