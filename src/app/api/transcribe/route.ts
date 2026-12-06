import { NextResponse } from 'next/server';
import { auth } from '@/lib/auth';
import { checkDistributedRateLimit } from '@/lib/rate-limit';
import { isAdminOrOwnerRole } from '@/lib/security';

const MAX_AUDIO_BYTES = 5 * 1024 * 1024; // 5 MB

function hasValidAudioMagicBytes(buf: Uint8Array): boolean {
  if (buf.length < 4) return false;
  // WebM / Matroska: 1A 45 DF A3
  if (buf[0] === 0x1a && buf[1] === 0x45 && buf[2] === 0xdf && buf[3] === 0xa3) return true;
  // WAV / RIFF: "RIFF"
  if (buf[0] === 0x52 && buf[1] === 0x49 && buf[2] === 0x46 && buf[3] === 0x46) return true;
  // Ogg: "OggS"
  if (buf[0] === 0x4f && buf[1] === 0x67 && buf[2] === 0x67 && buf[3] === 0x53) return true;
  // FLAC: "fLaC"
  if (buf[0] === 0x66 && buf[1] === 0x4c && buf[2] === 0x61 && buf[3] === 0x43) return true;
  // MP3 ID3 or MPEG sync frame
  if (buf[0] === 0x49 && buf[1] === 0x44 && buf[2] === 0x33) return true;
  if (buf[0] === 0xff && (buf[1] & 0xe0) === 0xe0) return true;
  // MP4 / M4A: "ftyp" at offset 4
  if (buf.length >= 8 && buf[4] === 0x66 && buf[5] === 0x74 && buf[6] === 0x79 && buf[7] === 0x70) return true;
  return false;
}

export async function POST(req: Request) {
  try {
    const session = await auth();
    const user = session?.user as { id?: string; companyId?: string; role?: string } | undefined;

    if (!user?.id || !user?.companyId) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    }

    if (!isAdminOrOwnerRole(user.role)) {
      return NextResponse.json({ error: 'Forbidden: Admin access required' }, { status: 403 });
    }

    const { limited } = await checkDistributedRateLimit(`transcribe:${user.companyId}:${user.id}`, 20, 60 * 1000);
    if (limited) {
      return NextResponse.json({ error: 'Rate limit exceeded. Please try again shortly.' }, { status: 429 });
    }

    const formData = await req.formData();
    const audioFile = formData.get('audio') as Blob | null;

    if (!audioFile || typeof audioFile.size !== 'number' || audioFile.size === 0) {
      return NextResponse.json({ error: 'No audio file provided' }, { status: 400 });
    }

    if (audioFile.size > MAX_AUDIO_BYTES) {
      return NextResponse.json({ error: 'Audio file exceeds 5 MB limit' }, { status: 413 });
    }

    if (audioFile.type && !audioFile.type.startsWith('audio/') && audioFile.type !== 'video/webm') {
      return NextResponse.json({ error: 'Invalid audio file type' }, { status: 400 });
    }

    const headerBytes = new Uint8Array(await audioFile.slice(0, 12).arrayBuffer());
    if (!hasValidAudioMagicBytes(headerBytes)) {
      return NextResponse.json({ error: 'Unsupported or corrupted audio file format' }, { status: 400 });
    }

    if (!process.env.GROQ_API_KEY) {
      return NextResponse.json({ error: 'Transcription service unavailable' }, { status: 503 });
    }

    const groqFormData = new FormData();
    groqFormData.append('file', audioFile, 'audio.webm');
    // Using the fastest, most capable whisper model on Groq
    groqFormData.append('model', 'whisper-large-v3');
    // Optional: force Sinhala for better accuracy
    // groqFormData.append('language', 'si');

    const response = await fetch('https://api.groq.com/openai/v1/audio/transcriptions', {
      method: 'POST',
      redirect: 'manual',
      signal: AbortSignal.timeout(20000),
      headers: {
        'Authorization': `Bearer ${process.env.GROQ_API_KEY}`
      },
      body: groqFormData
    });

    if (!response.ok) {
      const err = await response.text();
      console.error("Groq Whisper Error:", err);
      return NextResponse.json({ error: 'Transcription failed' }, { status: response.status });
    }

    const data = await response.json();
    return NextResponse.json({ text: data.text });
  } catch (error) {
    console.error('Transcription route error:', error);
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 });
  }
}
