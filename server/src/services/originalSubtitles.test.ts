import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { adoptOriginalSubtitles, adoptOriginalSubtitlesInPlace } from './originalSubtitles';

const VIDEO_ID = 'dubbedvid01';
const STEM = `20260101_A_dubbed_video_${VIDEO_ID}`;

/** What YouTube's machine captions of the original English audio say */
const ORIGINAL = 'WEBVTT\n\n00:00.000 --> 00:01.000\nThe original English captions.\n';
/** What yt-dlp's plain `en` can hold for a dubbed video: a translation from the Ukrainian audio track */
const TRANSLATED = 'WEBVTT\n\n00:00.000 --> 00:01.000\nEnglish translated from the Ukrainian dub.\n';
const HUMAN = 'WEBVTT\n\n00:00.000 --> 00:01.000\nWritten by a person.\n';

let dir: string;
const file = (name: string) => path.join(dir, name);
const read = (name: string) => fs.readFile(file(name), 'utf-8');
const exists = (name: string) =>
  fs.lstat(file(name)).then(
    () => true,
    () => false,
  );

async function seed(files: Record<string, string>): Promise<void> {
  for (const [name, body] of Object.entries(files)) {
    await fs.writeFile(file(name), body, 'utf-8');
  }
}

beforeEach(async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), 'original-subtitles-'));
});

afterEach(async () => {
  vi.restoreAllMocks();
  await fs.rm(dir, { recursive: true, force: true });
});

describe('adoptOriginalSubtitles', () => {
  it('leaves a language alone when no original-language captions arrived', async () => {
    await seed({ [`${STEM}.en.vtt`]: TRANSLATED });

    const lines = await adoptOriginalSubtitles(dir, STEM, ['en'], 'fresh', new Set());

    expect(await read(`${STEM}.en.vtt`)).toBe(TRANSLATED);
    expect(lines).toEqual([]);
  });

  it.each(['fresh', 'fill-gaps'] as const)(
    'saves the original-language captions under the plain name when no plain file arrived (%s)',
    async (mode) => {
      // YouTube answered the translated `en` with HTTP 429, and yt-dlp went on under -i
      await seed({ [`${STEM}.en-orig.vtt`]: ORIGINAL });

      const lines = await adoptOriginalSubtitles(dir, STEM, ['en'], mode, new Set());

      expect(await read(`${STEM}.en.vtt`)).toBe(ORIGINAL);
      expect(await exists(`${STEM}.en-orig.vtt`)).toBe(false);
      expect(lines).toEqual(['saved the original-language en captions (en-orig) as the en subtitles']);
    },
  );

  it('replaces the machine captions of a fresh run with the original-language ones', async () => {
    // For a video without dubbing the two files hold the same text; for a
    // dubbed one the plain file can be a translation from another audio track
    await seed({ [`${STEM}.en.vtt`]: TRANSLATED, [`${STEM}.en-orig.vtt`]: ORIGINAL });

    const lines = await adoptOriginalSubtitles(dir, STEM, ['en'], 'fresh', new Set());

    expect(await read(`${STEM}.en.vtt`)).toBe(ORIGINAL);
    expect(await exists(`${STEM}.en-orig.vtt`)).toBe(false);
    expect(lines).toEqual([]);
  });

  it('keeps a human track and drops the original-language captions', async () => {
    await seed({ [`${STEM}.en.vtt`]: HUMAN, [`${STEM}.en-orig.vtt`]: ORIGINAL });

    const lines = await adoptOriginalSubtitles(dir, STEM, ['en'], 'fresh', new Set(['en']));

    expect(await read(`${STEM}.en.vtt`)).toBe(HUMAN);
    expect(await exists(`${STEM}.en-orig.vtt`)).toBe(false);
    expect(lines).toEqual([]);
  });

  it('never replaces or removes an archived subtitle when it only fills gaps, as a repair does', async () => {
    // An archived `-orig` file is one written after a folder's language was
    // set to `en-orig` by hand, and set back to `en` later
    await seed({ [`${STEM}.en.vtt`]: TRANSLATED, [`${STEM}.en-orig.vtt`]: ORIGINAL });

    const lines = await adoptOriginalSubtitles(dir, STEM, ['en'], 'fill-gaps', new Set());

    expect(await read(`${STEM}.en.vtt`)).toBe(TRANSLATED);
    expect(await read(`${STEM}.en-orig.vtt`)).toBe(ORIGINAL);
    expect(lines).toEqual([]);
  });

  it('drops the original-language captions a gap-filling run wrote next to an existing subtitle', async () => {
    // The repair found `en` in place and fetched only `en-orig`: no gap to fill
    await seed({ [`${STEM}.en.vtt`]: TRANSLATED, [`${STEM}.en-orig.vtt`]: ORIGINAL });

    const lines = await adoptOriginalSubtitles(
      dir,
      STEM,
      ['en'],
      'fill-gaps',
      new Set(),
      new Set([`${STEM}.en-orig.vtt`]),
    );

    expect(await read(`${STEM}.en.vtt`)).toBe(TRANSLATED);
    expect(await exists(`${STEM}.en-orig.vtt`)).toBe(false);
    expect(lines).toEqual([]);
  });

  it('ignores the selectors that are not plain language codes', async () => {
    await seed({ [`${STEM}.en-orig.vtt`]: ORIGINAL });

    const lines = await adoptOriginalSubtitles(dir, STEM, ['all', 'en.*', '-live_chat', 'en-orig'], 'fresh', new Set());

    expect(await read(`${STEM}.en-orig.vtt`)).toBe(ORIGINAL);
    expect(await exists(`${STEM}.en.vtt`)).toBe(false);
    expect(lines).toEqual([]);
  });

  it('says which languages no subtitle arrived for, so a download is not silent about it', async () => {
    await seed({ [`${STEM}.pl.vtt`]: TRANSLATED });

    const lines = await adoptOriginalSubtitles(dir, STEM, ['pl', 'en'], 'fresh', new Set());

    expect(lines).toEqual(['no en subtitles could be fetched this run']);
  });

  it('never follows or moves a link in place of a subtitle', async () => {
    const outside = await fs.mkdtemp(path.join(os.tmpdir(), 'original-subtitles-outside-'));
    try {
      await fs.writeFile(path.join(outside, 'elsewhere.vtt'), 'not a subtitle of this video');
      // A link as the original-language file, and a link as the plain file
      await fs.symlink(path.join(outside, 'elsewhere.vtt'), file(`${STEM}.en-orig.vtt`));
      await fs.symlink(path.join(outside, 'elsewhere.vtt'), file(`${STEM}.pl.vtt`));
      await seed({ [`${STEM}.pl-orig.vtt`]: ORIGINAL });

      const lines = await adoptOriginalSubtitles(dir, STEM, ['en', 'pl'], 'fresh', new Set());

      expect((await fs.lstat(file(`${STEM}.en-orig.vtt`))).isSymbolicLink()).toBe(true);
      expect(await exists(`${STEM}.en.vtt`)).toBe(false);
      expect((await fs.lstat(file(`${STEM}.pl.vtt`))).isSymbolicLink()).toBe(true);
      expect(await read(`${STEM}.pl-orig.vtt`)).toBe(ORIGINAL);
      expect(await fs.readFile(path.join(outside, 'elsewhere.vtt'), 'utf-8')).toBe('not a subtitle of this video');
      expect(lines).toEqual([
        `left the en subtitles alone: ${STEM}.en-orig.vtt is not a regular file`,
        `left the pl subtitles alone: ${STEM}.pl.vtt is not a regular file`,
      ]);
    } finally {
      await fs.rm(outside, { recursive: true, force: true });
    }
  });

  it('refuses a stem that could reach outside the folder', async () => {
    const folder = path.join(dir, 'channel');
    await fs.mkdir(folder);
    await seed({ 'v.en-orig.vtt': ORIGINAL });

    const lines = await adoptOriginalSubtitles(folder, '../v', ['en'], 'fresh', new Set());

    expect(await read('v.en-orig.vtt')).toBe(ORIGINAL);
    expect(await exists('v.en.vtt')).toBe(false);
    expect(lines).toEqual(['left the subtitles alone: "../v" is not a usable file name']);
  });

  it('reports a language it could not change and still handles the others', async () => {
    await seed({ [`${STEM}.en-orig.vtt`]: ORIGINAL, [`${STEM}.pl-orig.vtt`]: ORIGINAL });
    const rename = fs.rename.bind(fs);
    vi.spyOn(fs, 'rename').mockImplementation(async (from, to) => {
      if (String(from).endsWith('.en-orig.vtt')) {
        throw Object.assign(new Error('EIO: i/o error, rename'), { code: 'EIO' });
      }
      return rename(from, to);
    });

    const lines = await adoptOriginalSubtitles(dir, STEM, ['en', 'pl'], 'fresh', new Set());

    expect(lines).toEqual([
      'could not put the original-language en captions in place: Error: EIO: i/o error, rename',
      'saved the original-language pl captions (pl-orig) as the pl subtitles',
    ]);
    expect(await read(`${STEM}.pl.vtt`)).toBe(ORIGINAL);
  });
});

describe('adoptOriginalSubtitlesInPlace', () => {
  const download = {
    type: 'download' as const,
    videoId: VIDEO_ID,
    subLangs: ['en'],
    requestsHumanSubtitles: true,
    writtenFiles: [] as string[],
  };

  it('finds the stem a download wrote from its original-language captions', async () => {
    // No info.json: a folder may turn it off with --no-write-info-json
    await seed({ [`${STEM}.mp4`]: 'video', [`${STEM}.en.vtt`]: TRANSLATED, [`${STEM}.en-orig.vtt`]: ORIGINAL });

    await adoptOriginalSubtitlesInPlace({ ...download, folderPath: dir });

    // Without an info.json to ask, the plain file counts as a human track
    expect(await read(`${STEM}.en.vtt`)).toBe(TRANSLATED);
    expect(await exists(`${STEM}.en-orig.vtt`)).toBe(false);
  });

  it('replaces the machine captions of a download whose info.json lists no human track', async () => {
    await seed({
      [`${STEM}.info.json`]: JSON.stringify({ id: VIDEO_ID, subtitles: {}, automatic_captions: { en: [] } }),
      [`${STEM}.en.vtt`]: TRANSLATED,
      [`${STEM}.en-orig.vtt`]: ORIGINAL,
    });

    await adoptOriginalSubtitlesInPlace({ ...download, folderPath: dir });

    expect(await read(`${STEM}.en.vtt`)).toBe(ORIGINAL);
    expect(await exists(`${STEM}.en-orig.vtt`)).toBe(false);
  });

  it('replaces the plain file when the folder turned human tracks off', async () => {
    // --no-write-subs: yt-dlp wrote machine captions under the name of the
    // human track the info.json still lists
    await seed({
      [`${STEM}.info.json`]: JSON.stringify({ id: VIDEO_ID, subtitles: { en: [{ ext: 'vtt' }] } }),
      [`${STEM}.en.vtt`]: TRANSLATED,
      [`${STEM}.en-orig.vtt`]: ORIGINAL,
    });

    await adoptOriginalSubtitlesInPlace({ ...download, folderPath: dir, requestsHumanSubtitles: false });

    expect(await read(`${STEM}.en.vtt`)).toBe(ORIGINAL);
  });

  it('keeps the plain file of a download whose info.json does not parse', async () => {
    await seed({
      [`${STEM}.info.json`]: '{"id": "dubbedvid01", cut',
      [`${STEM}.en.vtt`]: HUMAN,
      [`${STEM}.en-orig.vtt`]: ORIGINAL,
    });

    await adoptOriginalSubtitlesInPlace({ ...download, folderPath: dir });

    expect(await read(`${STEM}.en.vtt`)).toBe(HUMAN);
    expect(await exists(`${STEM}.en-orig.vtt`)).toBe(false);
  });

  it('keeps the plain file of a download whose info.json is not an object', async () => {
    await seed({ [`${STEM}.info.json`]: '[]', [`${STEM}.en.vtt`]: HUMAN, [`${STEM}.en-orig.vtt`]: ORIGINAL });

    await adoptOriginalSubtitlesInPlace({ ...download, folderPath: dir });

    expect(await read(`${STEM}.en.vtt`)).toBe(HUMAN);
  });

  it('fails for a folder it cannot list, so the queue logs a warning', async () => {
    // A file where the channel folder should be: the listing fails with ENOTDIR
    await seed({ 'not-a-folder': 'x' });

    await expect(adoptOriginalSubtitlesInPlace({ ...download, folderPath: file('not-a-folder') })).rejects.toThrow(
      /ENOTDIR/,
    );
  });

  it('reports a download that brought no subtitle, from the stem of its info.json', async () => {
    await seed({ [`${STEM}.mp4`]: 'video', [`${STEM}.info.json`]: JSON.stringify({ id: VIDEO_ID }) });

    const lines = await adoptOriginalSubtitlesInPlace({ ...download, folderPath: dir });

    expect(lines).toEqual(['no en subtitles could be fetched this run']);
  });

  it('leaves the files of another video alone', async () => {
    // Their stem ends in another id
    await seed({
      '20260101_Other_video_othervid001.info.json': JSON.stringify({ id: 'othervid001' }),
      '20260101_Other_video_othervid001.en-orig.vtt': ORIGINAL,
    });

    const lines = await adoptOriginalSubtitlesInPlace({ ...download, folderPath: dir });

    expect(await read('20260101_Other_video_othervid001.en-orig.vtt')).toBe(ORIGINAL);
    expect(lines).toEqual([]);
  });

  it('reads nothing when the folder asks for no plain language code', async () => {
    // A big info.json is not parsed for a run that cannot have original-language captions
    await seed({ [`${STEM}.info.json`]: JSON.stringify({ id: VIDEO_ID }) });
    const readdir = vi.spyOn(fs, 'readdir');

    const lines = await adoptOriginalSubtitlesInPlace({ ...download, folderPath: dir, subLangs: ['all'] });

    expect(readdir).not.toHaveBeenCalled();
    expect(lines).toEqual([]);
  });

  it('does nothing for a folder that is gone', async () => {
    const lines = await adoptOriginalSubtitlesInPlace({ ...download, folderPath: path.join(dir, 'unplugged') });

    expect(lines).toEqual([]);
  });

  it('fills only the gaps of a repair, under the stem it was given', async () => {
    const repair = { ...download, type: 'repair' as const, folderPath: dir, baseName: '20260101_Older name' };
    await seed({
      '20260101_Older name.en.vtt': TRANSLATED,
      '20260101_Older name.en-orig.vtt': ORIGINAL,
      '20260101_Older name.pl-orig.vtt': ORIGINAL,
    });

    const lines = await adoptOriginalSubtitlesInPlace({
      ...repair,
      subLangs: ['pl', 'en'],
      writtenFiles: ['20260101_Older name.en-orig.vtt', '20260101_Older name.pl-orig.vtt'],
    });

    expect(await read('20260101_Older name.en.vtt')).toBe(TRANSLATED);
    expect(await read('20260101_Older name.pl.vtt')).toBe(ORIGINAL);
    expect(await exists('20260101_Older name.en-orig.vtt')).toBe(false);
    expect(lines).toEqual(['saved the original-language pl captions (pl-orig) as the pl subtitles']);
  });
});
