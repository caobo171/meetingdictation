import { buildSegments, hasWords } from '@md/core';
import { NextResponse } from 'next/server';
import { z } from 'zod';

import { db } from '@/lib/db';
import { userFromBearer } from '@/lib/extToken';
import { FREE_RECORDINGS, isPro } from '@/lib/polar';

/**
 * A recording the extension saved on the learner's computer. Only its title
 * and transcript come here, so it is listed with the other recordings; the
 * media stays in the extension and the practice page asks the extension for it.
 * Saving the same recording again updates it. { remove: true, deviceKey }
 * takes back one the extension could then not download.
 */
const input = z.object({
  deviceKey: z.string().min(1).max(500),
  title: z.string().trim().min(1).max(200),
  sourceUrl: z.string().url().startsWith('https://').max(2000).nullable(),
  mediaType: z.string().regex(/^(audio|video)\/[\w.+-]+$/),
  cues: z
    .array(z.object({ start: z.number().finite(), end: z.number().finite(), text: z.string().max(2000), speaker: z.string().max(200).optional() }))
    .min(1)
    .max(20_000),
});

export async function POST(req: Request) {
  const userId = await userFromBearer(req);
  if (!userId) return NextResponse.json({ message: 'Not connected.' }, { status: 401 });
  const body = (await req.json().catch(() => null)) as Record<string, unknown> | null;
  if (body?.remove === true && typeof body.deviceKey === 'string') {
    await db.recording.deleteMany({ where: { userId, deviceKey: body.deviceKey, sourceType: 'device' } });
    return NextResponse.json({ ok: true });
  }
  const parsed = input.safeParse(body);
  if (!parsed.success) return NextResponse.json({ message: 'That recording could not be saved.' }, { status: 400 });
  const { deviceKey, title, sourceUrl, mediaType, cues } = parsed.data;
  const segmentCount = buildSegments(cues).filter((s) => hasWords(s.text)).length;
  if (!segmentCount) return NextResponse.json({ message: 'The transcript has no sentences to practise.' }, { status: 400 });

  const data = { title, sourceUrl, mediaType, cues: JSON.stringify(cues), segmentCount };
  const existing = await db.recording.findFirst({ where: { userId, deviceKey }, select: { id: true } });
  if (existing) {
    await db.recording.update({ where: { id: existing.id }, data });
    return NextResponse.json({ id: existing.id, created: false });
  }

  const user = await db.user.findUnique({ where: { id: userId } });
  if (!user) return NextResponse.json({ message: 'Not connected.' }, { status: 401 });
  if (!isPro(user) && (await db.recording.count({ where: { userId } })) >= FREE_RECORDINGS) {
    return NextResponse.json(
      { message: `Free accounts keep ${FREE_RECORDINGS} recordings. Upgrade to Pro for unlimited recordings, or delete one first.`, upgrade: true },
      { status: 402 },
    );
  }
  const rec = await db.recording.create({ data: { userId, sourceType: 'device', deviceKey, ...data } });
  return NextResponse.json({ id: rec.id, created: true });
}
