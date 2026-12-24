/**
 * TTS 连通性自检：node scripts/check-tts.mjs ["要合成的文本"] [音色]
 * 成功后在当前目录生成 tts-smoke.mp3（已被 .gitignore 忽略）。
 */
import { writeFile } from 'node:fs/promises';
import { MsEdgeTTS, OUTPUT_FORMAT } from 'msedge-tts';

const text = process.argv[2] || "Hi, I'm Emma. 我们开始练习英语口语吧。";
const voice = process.argv[3] || 'en-US-EmmaMultilingualNeural';

console.log(`合成中：${text}\n音色：${voice}`);
const tts = new MsEdgeTTS();
await tts.setMetadata(voice, OUTPUT_FORMAT.AUDIO_24KHZ_48KBITRATE_MONO_MP3);

const { audioStream } = tts.toStream(text);
const chunks = [];
for await (const chunk of audioStream) chunks.push(Buffer.from(chunk));
tts.close();

const mp3 = Buffer.concat(chunks);
if (mp3.length < 200) {
  console.error(`失败：音频过小（${mp3.length} 字节）`);
  process.exit(1);
}

await writeFile('tts-smoke.mp3', mp3);
console.log(`成功：tts-smoke.mp3，${mp3.length} 字节`);
