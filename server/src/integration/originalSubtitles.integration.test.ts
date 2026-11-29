import { readdirSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import type { QueueJob } from '@videodeck/shared/api';
import { QueueJobResponseSchema, QueueListResponseSchema, VideoStateResponseSchema } from '@videodeck/shared/schemas';
import type { DeepServerTestEnv } from '@videodeck/test-infra/deepServerTestEnv';
import { createDeepServerTestEnv, folderConfig, videoFiles } from '@videodeck/test-infra/deepServerTestEnv';

/**
 * Subtitles of videos YouTube dubs automatically, over the real queue, the real
 * argument templates and the fake yt-dlp writing real files. Such a video has
 * one automatic caption track per audio language: yt-dlp lists the captions of
 * the original audio as `<lang>-orig`, and its plain `<lang>` can be a
 * translation from a dubbed track, which YouTube answers with HTTP 429. The
 * queue asks for both, and a job that writes into the channel folder (a
 * download, a sidecar repair) leaves only the plain `<stem>.<lang>.vtt`.
 *
 * `FAKE_YTDLP_RATE_LIMIT_SUB_LANG=en` stands for YouTube refusing the
 * translated `en`; the fake writes every other language it is asked for, with
 * one body for all of them.
 */
describe('original-language captions of a job that writes into the channel folder', () => {
  let env: DeepServerTestEnv;

  /** The body of every subtitle the fake yt-dlp writes */
  const FAKE_SUBTITLE = 'WEBVTT\n\n00:00.000 --> 00:01.000\nDeep test subtitle line.\n';
  /** How long a job of the fake yt-dlp may take: its progress lines are paced at 600 ms */
  const JOB_BUDGET_MS = 15_000;
  const TEST_TIMEOUT_MS = 30_000;

  beforeAll(async () => {
    env = await createDeepServerTestEnv();
  });

  afterAll(async () => {
    await env.dispose();
  });

  afterEach(() => {
    delete process.env.FAKE_YTDLP_RATE_LIMIT_SUB_LANG;
  });

  /** The job of one video, with its log, once the queue reports it finished */
  async function finishedJob(folderPath: string, videoId: string): Promise<QueueJob> {
    const deadline = Date.now() + JOB_BUDGET_MS;
    while (Date.now() < deadline) {
      const list = QueueListResponseSchema.parse(
        (await env.agent.get('/api/folder/queue').query({ folderPath }).expect(200)).body,
      );
      const job = list.jobs.find((candidate) => candidate.videoId === videoId);
      if (job !== undefined && job.status !== 'queued' && job.status !== 'running') {
        return QueueJobResponseSchema.parse((await env.agent.get(`/api/folder/queue/${job.id}`).expect(200)).body).job;
      }
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    throw new Error(`the job of ${videoId} did not finish within ${JOB_BUDGET_MS} ms`);
  }

  async function download(folderPath: string, videoId: string): Promise<QueueJob> {
    await env.agent
      .post('/api/folder/queue')
      .send({ folderPath, type: 'download', videos: [{ videoUrl: `https://www.youtube.com/watch?v=${videoId}` }] })
      .expect(202);
    return finishedJob(folderPath, videoId);
  }

  async function repairSidecars(folderPath: string, videoId: string): Promise<QueueJob> {
    await env.agent
      .post('/api/folder/repair')
      .send({ folderPath, method: 'sidecars', videos: [{ videoId }] })
      .expect(202);
    return finishedJob(folderPath, videoId);
  }

  /** What the folder index says about the video's subtitles */
  async function subtitleState(
    folderPath: string,
    videoId: string,
  ): Promise<{ subLangs?: string[]; missing: string[] }> {
    const { state } = VideoStateResponseSchema.parse(
      (await env.agent.get('/api/folder/video-state').query({ folderPath, videoId }).expect(200)).body,
    );
    return { ...(state.files === null ? {} : { subLangs: state.files.subLangs }), missing: state.missing };
  }

  /** The subtitle files of one stem in the folder */
  const subtitleFiles = (folderPath: string, stem: string): string[] =>
    readdirSync(folderPath)
      .filter((name) => name.startsWith(`${stem}.`) && name.endsWith('.vtt'))
      .sort();

  it(
    'saves a download the original-language captions as its subtitle when YouTube refuses the translated one',
    async () => {
      const folderPath = await env.seedFolder('dubbed-refused', { 'config.json': folderConfig() });
      env.setFolders('dubbed-refused');
      process.env.FAKE_YTDLP_RATE_LIMIT_SUB_LANG = 'en';

      const job = await download(folderPath, 'dubbedvid01');

      expect(job.status).toBe('done');
      // The fake names a download `<date>_Fake video <id>_<id>`
      const stem = '20260101_Fake video dubbedvid01_dubbedvid01';
      expect(await readFile(path.join(folderPath, `${stem}.en.vtt`), 'utf-8')).toBe(FAKE_SUBTITLE);
      expect(subtitleFiles(folderPath, stem)).toEqual([`${stem}.en.vtt`]);
      expect(job.log).toContain('saved the original-language en captions (en-orig) as the en subtitles');
      // The folder index refresh after the job saw the final files
      expect(await subtitleState(folderPath, 'dubbedvid01')).toEqual({ subLangs: ['en'], missing: [] });
    },
    TEST_TIMEOUT_MS,
  );

  it(
    'leaves a download one subtitle per language when both tracks answer',
    async () => {
      const folderPath = await env.seedFolder('dubbed-both', { 'config.json': folderConfig() });
      env.setFolders('dubbed-both');

      await download(folderPath, 'bothanswer1');

      const stem = '20260101_Fake video bothanswer1_bothanswer1';
      expect(subtitleFiles(folderPath, stem)).toEqual([`${stem}.en.vtt`]);
      expect(await readFile(path.join(folderPath, `${stem}.en.vtt`), 'utf-8')).toBe(FAKE_SUBTITLE);
    },
    TEST_TIMEOUT_MS,
  );

  it(
    'keeps the subtitle a sidecar repair finds, and drops the original-language captions it fetched',
    async () => {
      const archived = 'WEBVTT\n\n00:00.000 --> 00:01.000\nArchived English subtitle.\n';
      const folderPath = await env.seedFolder('repair-keeps', {
        'config.json': folderConfig(),
        ...videoFiles('repairkeep1', 'Repair keeps'),
        '20260101_Repair keeps.en.vtt': archived,
      });
      env.setFolders('repair-keeps');

      const job = await repairSidecars(folderPath, 'repairkeep1');

      expect(job.status).toBe('done');
      expect(await readFile(path.join(folderPath, '20260101_Repair keeps.en.vtt'), 'utf-8')).toBe(archived);
      expect(subtitleFiles(folderPath, '20260101_Repair keeps')).toEqual(['20260101_Repair keeps.en.vtt']);
    },
    TEST_TIMEOUT_MS,
  );

  it(
    'fills the gap of a sidecar repair with the original-language captions',
    async () => {
      // With a comment, so the subtitle is the only gap the folder index can report
      const comments = [{ id: 'Ugx-seeded-comment', author: 'Seeded viewer', text: 'Seeded comment.' }];
      const { '20260101_Repair fills.en.vtt': _missing, ...files } = videoFiles('repairfill1', 'Repair fills', {
        comments,
      });
      const folderPath = await env.seedFolder('repair-fills', { 'config.json': folderConfig(), ...files });
      env.setFolders('repair-fills');
      process.env.FAKE_YTDLP_RATE_LIMIT_SUB_LANG = 'en';

      const job = await repairSidecars(folderPath, 'repairfill1');

      expect(job.status).toBe('done');
      expect(await readFile(path.join(folderPath, '20260101_Repair fills.en.vtt'), 'utf-8')).toBe(FAKE_SUBTITLE);
      expect(subtitleFiles(folderPath, '20260101_Repair fills')).toEqual(['20260101_Repair fills.en.vtt']);
      expect(await subtitleState(folderPath, 'repairfill1')).toEqual({ subLangs: ['en'], missing: [] });
    },
    TEST_TIMEOUT_MS,
  );
});
