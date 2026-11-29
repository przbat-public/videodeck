import * as fs from 'node:fs/promises';
import path from 'node:path';
import type { CommentWithReplies, ReindexStatus, VideoListItem } from '@videodeck/shared/api';
import {
  ChannelsResponseSchema,
  CommentsResponseSchema,
  INDEX_RECREATION_RUNNING_CODE,
  REINDEX_RUNNING_CODE,
  RecreateIndicesStatusSchema,
  ReindexStatusSchema,
  SearchResponseSchema,
  VideoDetailsResponseSchema,
  VideoSummaryReadySchema,
  VideoSummaryResponseSchema,
} from '@videodeck/shared/schemas';
import express from 'express';
import request from 'supertest';
import type { Mocked, MockedFunction, MockInstance } from 'vitest';
import { createApp } from '../app';
import { loadCommentTree } from '../services/commentStore';
import {
  getRecreateIndicesStatus,
  getVideoByBaseName,
  getVideoByFilePath,
  getVideoByVideoId,
  isRecreateIndicesRunning,
  listChannelsByFolder,
  noteElasticsearchUnavailable,
  recreateAllIndices,
} from '../services/elasticsearchService';
import { getFolderPathsForCategory, listCategories, listChannelFolders } from '../services/folderConfig';
import {
  canGenerateSummary,
  generateSummary,
  readCachedSummary,
  SummaryUnavailableError,
} from '../services/summaryService';
import { getReindexStatus, getVideos, isReindexRunning, refreshVideosCache } from '../services/videoScanner';
import { getVideoFilePath } from '../utils/videoPathUtils';
import { resetIndexMaintenanceState } from './videos/indexMaintenance';

vi.mock('../services/videoScanner');
// Only the file-path join is mocked; normalizeFolderPath must stay real
// (the router compares folder paths against the allowed list with it)
vi.mock('../utils/videoPathUtils', async () => ({
  ...(await vi.importActual<typeof import('../utils/videoPathUtils')>('../utils/videoPathUtils')),
  getVideoFilePath: vi.fn(),
}));
vi.mock('node:fs/promises');
vi.mock('../services/elasticsearchService');
vi.mock('../services/folderConfig');
vi.mock('../services/summaryService');
vi.mock('../services/commentStore', () => ({
  loadCommentTree: vi.fn(),
}));
vi.mock('../config', async () => ({
  ...(await vi.importActual<typeof import('../config')>('../config')),
  getVideosFolderPaths: () => ['/test/videos', '/test/other'],
}));

const mockedGetVideos = getVideos as MockedFunction<typeof getVideos>;
const mockedGetVideoFilePath = getVideoFilePath as MockedFunction<typeof getVideoFilePath>;
const mockedFs = fs as Mocked<typeof fs>;
const mockedRefreshVideosCache = refreshVideosCache as MockedFunction<typeof refreshVideosCache>;
const mockedGetReindexStatus = getReindexStatus as MockedFunction<typeof getReindexStatus>;
const mockedIsReindexRunning = isReindexRunning as MockedFunction<typeof isReindexRunning>;
const mockedRecreateAllIndices = recreateAllIndices as MockedFunction<typeof recreateAllIndices>;
const mockedIsRecreateIndicesRunning = isRecreateIndicesRunning as MockedFunction<typeof isRecreateIndicesRunning>;
const mockedGetRecreateIndicesStatus = getRecreateIndicesStatus as MockedFunction<typeof getRecreateIndicesStatus>;
const mockedGetVideoByBaseName = getVideoByBaseName as MockedFunction<typeof getVideoByBaseName>;
const mockedGetVideoByVideoId = getVideoByVideoId as MockedFunction<typeof getVideoByVideoId>;
const mockedGetVideoByFilePath = getVideoByFilePath as MockedFunction<typeof getVideoByFilePath>;
const mockedListChannelsByFolder = listChannelsByFolder as MockedFunction<typeof listChannelsByFolder>;
const mockedListChannelFolders = listChannelFolders as MockedFunction<typeof listChannelFolders>;
const mockedLoadCommentTree = loadCommentTree as MockedFunction<typeof loadCommentTree>;
const mockedGetFolderPathsForCategory = getFolderPathsForCategory as MockedFunction<typeof getFolderPathsForCategory>;
const mockedListCategories = listCategories as MockedFunction<typeof listCategories>;
const mockedGenerateSummary = generateSummary as MockedFunction<typeof generateSummary>;
const mockedReadCachedSummary = readCachedSummary as MockedFunction<typeof readCachedSummary>;
const mockedCanGenerateSummary = canGenerateSummary as MockedFunction<typeof canGenerateSummary>;

/**
 * One loop turn. The refresh routes hand their work to a background promise,
 * so a test has to let that chain finish before reading the spy. A fixed delay
 * guesses how long a promise chain takes; an immediate runs right after the
 * microtasks and cannot flake.
 */
const flushAsync = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

describe('videos router', () => {
  let app: express.Application;
  let consoleErrorSpy: MockInstance;

  beforeEach(() => {
    vi.clearAllMocks();
    // Silence console output during tests (the spy is asserted against later)
    consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => {
      /* silence expected error logs */
    });
    vi.spyOn(console, 'log').mockImplementation(() => {
      /* silence expected info logs */
    });
    // Defaults for the real fs mocks: access/realpath succeed
    mockedFs.access.mockResolvedValue(undefined);
    mockedFs.realpath.mockImplementation((p) => Promise.resolve(String(p)));
    // clearAllMocks clears calls, not implementations: pin the two maintenance
    // flags so a test that sets one cannot leak into the ones after it
    mockedIsReindexRunning.mockReturnValue(false);
    mockedIsRecreateIndicesRunning.mockReturnValue(false);
    // The router keeps a third guard of its own for the window between
    // accepting a job and the service reporting itself running, and it is
    // module-level: a test that accepted a job would answer the next one 409.
    resetIndexMaintenanceState();

    app = createApp();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  describe('GET /api/videos/search', () => {
    it('should return videos for a query', async () => {
      const mockVideos: VideoListItem[] = [
        {
          baseName: '20231201_TestVideo',
          title: 'Test Video',
          description: 'A test video',
          videoPath: '20231201_TestVideo.mp4',
          thumbnailPath: '20231201_TestVideo.webp',
          folderPath: '/test/videos',
          comments: [],
        },
      ];

      mockedGetVideos.mockResolvedValue({ videos: mockVideos, total: 100 });

      const response = await request(app).get('/api/videos/search?q=test');

      expect(response.status).toBe(200);
      expect(SearchResponseSchema.parse(response.body)).toEqual({
        videos: mockVideos,
        totalCount: 100,
      });
      expect(mockedGetVideos).toHaveBeenCalledWith('test', 'relevance', undefined, {
        offset: 0,
        limit: 100,
        signal: expect.any(AbortSignal),
      });
    });

    it('passes the channel filter to the search service and ignores the legacy date params', async () => {
      mockedGetVideos.mockResolvedValue({ videos: [], total: 0 });

      const response = await request(app).get(
        '/api/videos/search?q=x&channel=Jordan%20B%20Peterson&dateFrom=2024-01-05&dateTo=2025-12-31',
      );

      expect(response.status).toBe(200);
      expect(mockedGetVideos).toHaveBeenCalledWith('x', 'relevance', undefined, {
        offset: 0,
        limit: 100,
        channel: 'Jordan B Peterson',
        signal: expect.any(AbortSignal),
      });
    });

    it('reports the category of every channel a channel folder holds', async () => {
      mockedListChannelsByFolder.mockResolvedValue({
        '/videos/fpv': ['Alpha', 'Alpha (old)'],
        '/videos/psychology': ['Beta'],
      });
      mockedListChannelFolders.mockResolvedValue([
        { folderPath: '/videos/fpv', category: 'fpv' },
        { folderPath: '/videos/psychology', category: 'psychology' },
      ]);

      const response = await request(app).get('/api/videos/channels');

      expect(response.status).toBe(200);
      expect(ChannelsResponseSchema.parse(response.body)).toEqual({
        channels: ['Alpha', 'Alpha (old)', 'Beta'],
        // A renamed channel keeps both names, the most frequent one first for
        // the console's search link
        folders: { '/videos/fpv': 'Alpha', '/videos/psychology': 'Beta' },
        channelCategories: { Alpha: 'fpv', 'Alpha (old)': 'fpv', Beta: 'psychology' },
      });
    });

    it('drops names that no channel folder carries', async () => {
      // A folder of single downloads gathers channels from all over YouTube.
      // Its names belong to no folder the filter can offer, so they stay out
      // of `channels` while the console still gets the folder's top name.
      mockedListChannelsByFolder.mockResolvedValue({
        '/videos/fpv': ['Alpha'],
        '/videos/pojedyncze': ['Somebody Else'],
      });
      mockedListChannelFolders.mockResolvedValue([{ folderPath: '/videos/fpv', category: 'fpv' }]);

      const response = await request(app).get('/api/videos/channels');

      expect(ChannelsResponseSchema.parse(response.body)).toEqual({
        channels: ['Alpha'],
        folders: { '/videos/fpv': 'Alpha', '/videos/pojedyncze': 'Somebody Else' },
        channelCategories: { Alpha: 'fpv' },
      });
    });

    it('keeps a channel folder that declares no category', async () => {
      mockedListChannelsByFolder.mockResolvedValue({ '/videos/other': ['Gamma'] });
      mockedListChannelFolders.mockResolvedValue([{ folderPath: '/videos/other' }]);

      const response = await request(app).get('/api/videos/channels');

      expect(ChannelsResponseSchema.parse(response.body)).toEqual({
        channels: ['Gamma'],
        folders: { '/videos/other': 'Gamma' },
        channelCategories: {},
      });
    });

    it('reports failures as 500', async () => {
      mockedListChannelsByFolder.mockRejectedValue(new Error('cluster gone'));

      const response = await request(app).get('/api/videos/channels');

      expect(response.status).toBe(500);
      expect(response.body).toEqual({ error: 'Internal server error' });
    });

    it('ranks a phrase by relevance and a blank one newest first when no sort is given', async () => {
      const mockVideos: VideoListItem[] = [];
      mockedGetVideos.mockResolvedValue({ videos: mockVideos, total: 0 });

      const response = await request(app).get('/api/videos/search?q=test');

      expect(response.status).toBe(200);
      expect(mockedGetVideos).toHaveBeenCalledWith('test', 'relevance', undefined, {
        offset: 0,
        limit: 100,
        signal: expect.any(AbortSignal),
      });

      // Whitespace is no phrase: the list stays newest first
      await request(app).get('/api/videos/search?q=%20%20').expect(200);
      expect(mockedGetVideos).toHaveBeenLastCalledWith('  ', 'date-desc', undefined, {
        offset: 0,
        limit: 100,
        signal: expect.any(AbortSignal),
      });
    });

    it('should use provided sort parameter', async () => {
      const mockVideos: VideoListItem[] = [];
      mockedGetVideos.mockResolvedValue({ videos: mockVideos, total: 0 });

      const response = await request(app).get('/api/videos/search?q=test&sort=views-desc');

      expect(response.status).toBe(200);
      expect(mockedGetVideos).toHaveBeenCalledWith('test', 'views-desc', undefined, {
        offset: 0,
        limit: 100,
        signal: expect.any(AbortSignal),
      });
    });

    it('accepts relevance as a sort option', async () => {
      mockedGetVideos.mockResolvedValue({ videos: [], total: 0 });

      const response = await request(app).get('/api/videos/search?q=test&sort=relevance');

      expect(response.status).toBe(200);
      expect(mockedGetVideos).toHaveBeenCalledWith('test', 'relevance', undefined, {
        offset: 0,
        limit: 100,
        signal: expect.any(AbortSignal),
      });
    });

    it('passes offset and limit through to the search', async () => {
      mockedGetVideos.mockResolvedValue({ videos: [], total: 0 });

      await request(app).get('/api/videos/search?q=test&offset=200&limit=25');

      expect(mockedGetVideos).toHaveBeenCalledWith('test', 'relevance', undefined, {
        offset: 200,
        limit: 25,
        signal: expect.any(AbortSignal),
      });
    });

    it('falls back to defaults for malformed offset and limit', async () => {
      mockedGetVideos.mockResolvedValue({ videos: [], total: 0 });

      await request(app).get('/api/videos/search?q=test&offset=abc&limit=-5');

      expect(mockedGetVideos).toHaveBeenCalledWith('test', 'relevance', undefined, {
        offset: 0,
        limit: 100,
        signal: expect.any(AbortSignal),
      });
    });

    it('falls back to the default sort for unknown or repeated sort values', async () => {
      mockedGetVideos.mockResolvedValue({ videos: [], total: 0 });

      await request(app).get('/api/videos/search?q=test&sort=title-asc');
      expect(mockedGetVideos).toHaveBeenLastCalledWith('test', 'relevance', undefined, {
        offset: 0,
        limit: 100,
        signal: expect.any(AbortSignal),
      });

      await request(app).get('/api/videos/search?q=test&sort=views-desc&sort=likes-asc');
      expect(mockedGetVideos).toHaveBeenLastCalledWith('test', 'relevance', undefined, {
        offset: 0,
        limit: 100,
        signal: expect.any(AbortSignal),
      });
    });

    it('should handle empty query', async () => {
      const mockVideos: VideoListItem[] = [];
      mockedGetVideos.mockResolvedValue({ videos: mockVideos, total: 0 });

      const response = await request(app).get('/api/videos/search');

      expect(response.status).toBe(200);
      expect(response.body).toEqual({ videos: mockVideos, totalCount: 0 });
      expect(mockedGetVideos).toHaveBeenCalledWith(undefined, 'date-desc', undefined, {
        offset: 0,
        limit: 100,
        signal: expect.any(AbortSignal),
      });
    });

    it('should handle errors from getVideos', async () => {
      const error = new Error('Failed to load videos');
      mockedGetVideos.mockRejectedValue(error);

      const response = await request(app).get('/api/videos/search?q=test');

      expect(response.status).toBe(500);
      expect(response.body).toEqual({
        error: 'Internal server error',
      });
    });

    it('should handle non-Error exceptions', async () => {
      mockedGetVideos.mockRejectedValue('String error');

      const response = await request(app).get('/api/videos/search?q=test');

      expect(response.status).toBe(500);
      expect(response.body).toEqual({
        error: 'Internal server error',
      });
    });

    it('limits the search to the folders of the requested category', async () => {
      mockedGetVideos.mockResolvedValue({ videos: [], total: 12 });
      mockedGetFolderPathsForCategory.mockResolvedValue(['/test/videos']);

      const response = await request(app).get('/api/videos/search?q=test&category=%20fpv%20');

      expect(response.status).toBe(200);
      expect(mockedGetFolderPathsForCategory).toHaveBeenCalledWith('fpv');
      expect(mockedGetVideos).toHaveBeenCalledWith('test', 'relevance', ['/test/videos'], {
        offset: 0,
        limit: 100,
        signal: expect.any(AbortSignal),
      });
      expect(response.body.totalCount).toBe(12);
    });

    it('returns nothing for a category no folder declares', async () => {
      mockedGetVideos.mockResolvedValue({ videos: [], total: 0 });
      mockedGetFolderPathsForCategory.mockResolvedValue([]);

      const response = await request(app).get('/api/videos/search?category=nope');

      expect(response.status).toBe(200);
      expect(response.body).toEqual({ videos: [], totalCount: 0 });
      expect(mockedGetVideos).toHaveBeenCalledWith(undefined, 'date-desc', [], {
        offset: 0,
        limit: 100,
        signal: expect.any(AbortSignal),
      });
    });

    it('ignores a blank category instead of matching nothing', async () => {
      mockedGetVideos.mockResolvedValue({ videos: [], total: 0 });

      await request(app).get('/api/videos/search?category=%20%20');

      expect(mockedGetFolderPathsForCategory).not.toHaveBeenCalled();
      expect(mockedGetVideos).toHaveBeenCalledWith(undefined, 'date-desc', undefined, {
        offset: 0,
        limit: 100,
        signal: expect.any(AbortSignal),
      });
    });
  });

  describe('GET /api/videos/categories', () => {
    it('returns the categories declared in the folder configs', async () => {
      mockedListCategories.mockResolvedValue(['fpv', 'psychology']);

      const response = await request(app).get('/api/videos/categories');

      expect(response.status).toBe(200);
      expect(response.body).toEqual({ categories: ['fpv', 'psychology'] });
    });

    it('reports failures as 500', async () => {
      mockedListCategories.mockRejectedValue(new Error('disk gone'));

      const response = await request(app).get('/api/videos/categories');

      expect(response.status).toBe(500);
      expect(response.body).toEqual({ error: 'Internal server error' });
    });
  });

  describe('POST /api/videos/refreshCache', () => {
    it('should start cache refresh process and return immediately', async () => {
      mockedRefreshVideosCache.mockResolvedValue(undefined);

      const response = await request(app).post('/api/videos/refreshCache');

      expect(response.status).toBe(202);
      expect(response.body).toEqual({
        message: 'Cache refresh process started',
        status: 'ok',
      });
      expect(mockedRefreshVideosCache).toHaveBeenCalled();
    });

    it('passes onlyMissing=1 so cached folders are skipped', async () => {
      mockedRefreshVideosCache.mockResolvedValue(undefined);

      const response = await request(app).post('/api/videos/refreshCache?onlyMissing=1');

      expect(response.status).toBe(202);
      expect(mockedRefreshVideosCache).toHaveBeenCalledWith({ onlyMissing: true });
    });

    it('should handle errors in background without affecting response', async () => {
      const error = new Error('Failed to refresh');
      mockedRefreshVideosCache.mockRejectedValue(error);

      const response = await request(app).post('/api/videos/refreshCache');

      // Response should still be 200 because errors are handled in background
      expect(response.status).toBe(202);
      expect(response.body).toEqual({
        message: 'Cache refresh process started',
        status: 'ok',
      });
      expect(mockedRefreshVideosCache).toHaveBeenCalled();

      // The catch handler runs in the background: one loop turn lets it log
      await flushAsync();
      expect(consoleErrorSpy).toHaveBeenCalledWith(
        expect.stringContaining('Error refreshing cache in background:'),
        error,
      );
    });

    it('returns 409 with the current status when a reindex is already running', async () => {
      const running: ReindexStatus = {
        running: true,
        foldersDone: 2,
        foldersTotal: 5,
        filesDone: 10,
        filesTotal: 100,
        indexed: 40,
        skipped: 1,
        rejected: 0,
        errors: [],
        folderErrors: 0,
      };
      mockedIsReindexRunning.mockReturnValue(true);
      mockedGetReindexStatus.mockReturnValue(running);

      const response = await request(app).post('/api/videos/refreshCache');

      expect(response.status).toBe(409);
      expect(response.body).toMatchObject({ error: 'Reindex already running', status: running });
      expect(mockedRefreshVideosCache).not.toHaveBeenCalled();
    });

    it('returns 409 naming the recreation as the lock holder, not a stale reindex status', async () => {
      mockedIsRecreateIndicesRunning.mockReturnValue(true);

      const response = await request(app).post('/api/videos/refreshCache');

      expect(response.status).toBe(409);
      // Without the code the client reads /refreshCache/status, which still
      // describes the LAST reindex, and toasts it as this request's result.
      expect(response.body).toMatchObject({
        error: 'Index recreation running',
        code: INDEX_RECREATION_RUNNING_CODE,
      });
      expect(response.body.status).toBeUndefined();
      expect(mockedRefreshVideosCache).not.toHaveBeenCalled();
    });
  });

  describe('GET /api/videos/refreshCache/status', () => {
    it('returns the reindex status', async () => {
      const status = {
        running: true,
        startedAt: '2025-01-01T00:00:00.000Z',
        currentFolder: '/test/videos',
        foldersDone: 1,
        foldersTotal: 3,
        filesDone: 40,
        filesTotal: 120,
        indexed: 140,
        skipped: 2,
        rejected: 1,
        errors: [],
        folderErrors: 0,
      };
      mockedGetReindexStatus.mockReturnValue(status);

      const response = await request(app).get('/api/videos/refreshCache/status');

      expect(response.status).toBe(200);
      expect(ReindexStatusSchema.parse(response.body)).toEqual(status);
    });
  });

  describe('POST /api/videos/recreateIndices', () => {
    it('should start indices recreation process and return immediately', async () => {
      mockedRecreateAllIndices.mockResolvedValue(undefined);

      const response = await request(app).post('/api/videos/recreateIndices');

      expect(response.status).toBe(202);
      expect(response.body).toEqual({
        message: 'Indices recreation process started',
        status: 'ok',
      });
      expect(mockedRecreateAllIndices).toHaveBeenCalled();
    });

    it('should handle errors in background without affecting response', async () => {
      const error = new Error('Failed to recreate indices');
      mockedRecreateAllIndices.mockRejectedValue(error);

      const response = await request(app).post('/api/videos/recreateIndices');

      // Response should still be 202 because errors are handled in background
      expect(response.status).toBe(202);
      expect(response.body).toEqual({
        message: 'Indices recreation process started',
        status: 'ok',
      });
      expect(mockedRecreateAllIndices).toHaveBeenCalled();

      // The catch handler runs in the background: one loop turn lets it log
      await flushAsync();
      expect(consoleErrorSpy).toHaveBeenCalledWith(
        expect.stringContaining('Error recreating indices in background:'),
        error,
      );
    });

    it('should return 409 when a recreation is already running', async () => {
      mockedIsRecreateIndicesRunning.mockReturnValue(true);

      const response = await request(app).post('/api/videos/recreateIndices');

      expect(response.status).toBe(409);
      expect(response.body).toEqual({
        error: 'Index recreation already running',
        message: 'Index recreation is already in progress',
      });
      expect(mockedRecreateAllIndices).not.toHaveBeenCalled();
    });

    it('should return 409 naming the reindex as the lock holder', async () => {
      mockedIsReindexRunning.mockReturnValue(true);

      const response = await request(app).post('/api/videos/recreateIndices');

      expect(response.status).toBe(409);
      expect(response.body).toEqual({
        error: 'Reindex running',
        message: 'A reindex is in progress',
        code: REINDEX_RUNNING_CODE,
      });
      expect(mockedRecreateAllIndices).not.toHaveBeenCalled();
    });

    it('refuses the second index maintenance job until the first one finishes', async () => {
      // This test starts a real recreation at the end, so it has to give the
      // mock a promise to settle: a bare vi.fn() returns undefined, and
      // `.finally` on it throws before the flag it guards can be cleared.
      mockedRecreateAllIndices.mockResolvedValue(undefined);
      let finishRefresh: (() => void) | undefined;
      mockedRefreshVideosCache.mockImplementation(
        () =>
          new Promise<void>((resolve) => {
            finishRefresh = resolve;
          }),
      );

      expect((await request(app).post('/api/videos/refreshCache')).status).toBe(202);
      expect((await request(app).post('/api/videos/recreateIndices')).status).toBe(409);
      expect(mockedRecreateAllIndices).not.toHaveBeenCalled();

      finishRefresh?.();
      await flushAsync();

      const afterFinish = await request(app).post('/api/videos/recreateIndices');
      expect(afterFinish.status).toBe(202);
      expect(mockedRecreateAllIndices).toHaveBeenCalled();
    });
  });

  describe('GET /api/videos/recreateIndices/status', () => {
    it('should return the current recreation status', async () => {
      const status = {
        running: false,
        startedAt: '2025-01-01T10:00:00.000Z',
        finishedAt: '2025-01-01T10:01:00.000Z',
        foldersDone: 2,
        foldersTotal: 2,
        errors: [],
      };
      mockedGetRecreateIndicesStatus.mockReturnValue(status);

      const response = await request(app).get('/api/videos/recreateIndices/status');

      expect(response.status).toBe(200);
      expect(RecreateIndicesStatusSchema.parse(response.body)).toEqual(status);
    });
  });

  describe('GET /api/videos/file/:filename', () => {
    const mockVideo: VideoListItem = {
      baseName: '20231201_TestVideo',
      title: 'Test Video',
      description: 'A test video',
      videoPath: '20231201_TestVideo.mp4',
      thumbnailPath: '20231201_TestVideo.webp',
      folderPath: '/test/videos',
      comments: [],
    };

    let sendFileSpy: MockInstance;

    beforeEach(() => {
      // Mock res.sendFile to prevent actual file sending
      // We need to do this after app creation but before request
      // The route calls sendFile(path) only, so the options/callback overload is not needed
      sendFileSpy = vi.spyOn(express.response, 'sendFile').mockImplementation(function (
        this: express.Response,
        filePath: string,
      ) {
        // Like the real send, keep a Content-Type the route already set and
        // type the file by its extension only when it set none. A stand-in
        // that always wrote its own let the type assertions below pass
        // whatever the route sent.
        if (this.getHeader('Content-Type') === undefined) {
          this.type(path.extname(filePath));
        }
        // End the response to prevent hanging
        this.status(200).end();
      });
    });

    afterEach(() => {
      sendFileSpy.mockRestore();
    });

    it('should serve video file (.mp4)', async () => {
      const filename = '20231201_TestVideo.mp4';
      const mockFilePath = '/test/videos/20231201_TestVideo.mp4';

      mockedGetVideoByFilePath.mockResolvedValue(mockVideo);
      mockedGetVideoFilePath.mockReturnValue(mockFilePath);
      mockedFs.realpath.mockImplementation((p) => Promise.resolve(String(p)));

      const response = await request(app).get(`/api/videos/file/${filename}`);

      expect(response.status).toBe(200);
      expect(mockedGetVideoByFilePath).toHaveBeenCalledWith(filename);
      expect(mockedGetVideoFilePath).toHaveBeenCalledWith(filename, '/test/videos');
      expect(mockedFs.realpath).toHaveBeenCalledWith(mockFilePath);
    });

    it('should serve thumbnail file (.webp)', async () => {
      const filename = '20231201_TestVideo.webp';
      const mockFilePath = '/test/videos/20231201_TestVideo.webp';

      mockedGetVideoByFilePath.mockResolvedValue(mockVideo);
      mockedGetVideoFilePath.mockReturnValue(mockFilePath);
      mockedFs.realpath.mockImplementation((p) => Promise.resolve(String(p)));

      const response = await request(app).get(`/api/videos/file/${filename}`);

      expect(response.status).toBe(200);
      expect(mockedGetVideoFilePath).toHaveBeenCalledWith(filename, '/test/videos');
    });

    it('should find video by videoPath', async () => {
      const filename = '20231201_TestVideo.mp4';
      const mockFilePath = '/test/videos/20231201_TestVideo.mp4';

      const videoWithMatchingPath: VideoListItem = {
        ...mockVideo,
        videoPath: filename,
      };

      mockedGetVideoByFilePath.mockResolvedValue(videoWithMatchingPath);
      mockedGetVideoFilePath.mockReturnValue(mockFilePath);
      mockedFs.realpath.mockImplementation((p) => Promise.resolve(String(p)));

      await request(app).get(`/api/videos/file/${filename}`);

      expect(mockedGetVideoFilePath).toHaveBeenCalledWith(filename, '/test/videos');
    });

    it('should find video by thumbnailPath', async () => {
      const filename = '20231201_TestVideo.webp';
      const mockFilePath = '/test/videos/20231201_TestVideo.webp';

      const videoWithMatchingThumbnail: VideoListItem = {
        ...mockVideo,
        thumbnailPath: filename,
      };

      mockedGetVideoByFilePath.mockResolvedValue(videoWithMatchingThumbnail);
      mockedGetVideoFilePath.mockReturnValue(mockFilePath);
      mockedFs.realpath.mockImplementation((p) => Promise.resolve(String(p)));

      await request(app).get(`/api/videos/file/${filename}`);

      expect(mockedGetVideoFilePath).toHaveBeenCalledWith(filename, '/test/videos');
    });

    it('should return 404 when the file is not indexed (no fallback to a guessed folder)', async () => {
      const filename = 'nonexistent.mp4';

      mockedGetVideoByFilePath.mockResolvedValue(null);

      const response = await request(app).get(`/api/videos/file/${filename}`);

      expect(response.status).toBe(404);
      expect(response.body).toEqual({ error: 'File not found' });
      expect(mockedGetVideoFilePath).not.toHaveBeenCalled();
    });

    it('should handle file access errors', async () => {
      const filename = 'test.mp4';
      const mockFilePath = '/test/videos/test.mp4';

      mockedGetVideoByFilePath.mockResolvedValue(mockVideo);
      mockedGetVideoFilePath.mockReturnValue(mockFilePath);
      mockedFs.realpath.mockRejectedValue(new Error('Permission denied'));

      const response = await request(app).get(`/api/videos/file/${filename}`);

      expect(response.status).toBe(404);
      expect(response.body).toEqual({ error: 'File not found' });
    });

    it('should set correct Content-Type for .mp4 files', async () => {
      const filename = 'test.mp4';
      const mockFilePath = '/test/videos/test.mp4';

      mockedGetVideoByFilePath.mockResolvedValue(mockVideo);
      mockedGetVideoFilePath.mockReturnValue(mockFilePath);
      mockedFs.realpath.mockImplementation((p) => Promise.resolve(String(p)));

      const response = await request(app).get(`/api/videos/file/${filename}`);

      expect(response.status).toBe(200);
      expect(response.headers['content-type']).toBe('video/mp4');
      expect(response.headers['cache-control']).toBe('public, max-age=31536000, immutable');
    });

    it('should serve subtitle files with cue settings stripped (centered captions)', async () => {
      const filename = 'test.en.vtt';
      const mockFilePath = '/test/videos/test.en.vtt';

      mockedGetVideoByFilePath.mockResolvedValue(mockVideo);
      mockedGetVideoFilePath.mockReturnValue(mockFilePath);
      mockedFs.realpath.mockImplementation((p) => Promise.resolve(String(p)));
      mockedFs.readFile.mockResolvedValue('WEBVTT\n\n00:00:03.360 --> 00:00:05.200 align:start position:0%\ntext\n');

      const response = await request(app).get(`/api/videos/file/${filename}`);

      expect(response.status).toBe(200);
      expect(response.headers['content-type']).toContain('text/vtt');
      // Subtitles change in place on updates — the client must revalidate
      expect(response.headers['cache-control']).toBe('no-cache');
      expect(response.text).toBe('WEBVTT\n\n00:00:03.360 --> 00:00:05.200\ntext\n');
    });

    it('should set correct Content-Type for .webp files', async () => {
      const filename = 'test.webp';
      const mockFilePath = '/test/videos/test.webp';

      mockedGetVideoByFilePath.mockResolvedValue(mockVideo);
      mockedGetVideoFilePath.mockReturnValue(mockFilePath);
      mockedFs.realpath.mockImplementation((p) => Promise.resolve(String(p)));

      const response = await request(app).get(`/api/videos/file/${filename}`);

      expect(response.status).toBe(200);
      expect(response.headers['content-type']).toBe('image/webp');
      expect(response.headers['cache-control']).toBe('public, max-age=31536000, immutable');
    });

    it('should use default Content-Type for unknown extensions', async () => {
      const filename = 'test.unknown';
      const mockFilePath = '/test/videos/test.unknown';

      mockedGetVideoByFilePath.mockResolvedValue(mockVideo);
      mockedGetVideoFilePath.mockReturnValue(mockFilePath);
      mockedFs.realpath.mockImplementation((p) => Promise.resolve(String(p)));

      const response = await request(app).get(`/api/videos/file/${filename}`);

      expect(response.status).toBe(200);
      expect(response.headers['content-type']).toBe('application/octet-stream');
    });

    it('should handle errors during file serving', async () => {
      const filename = 'test.mp4';
      const error = new Error('Failed to read file');

      mockedGetVideoByFilePath.mockResolvedValue(mockVideo);
      mockedGetVideoFilePath.mockImplementation(() => {
        throw error;
      });

      const response = await request(app).get(`/api/videos/file/${filename}`);

      expect(response.status).toBe(500);
      expect(response.body).toEqual({
        error: 'Internal server error',
      });
    });

    it('uses the folder query param without hitting Elasticsearch', async () => {
      const filename = '20231201_TestVideo.mp4';
      mockedGetVideoFilePath.mockReturnValue('/test/other/20231201_TestVideo.mp4');
      mockedFs.realpath.mockImplementation((p) => Promise.resolve(String(p)));

      const response = await request(app).get(`/api/videos/file/${filename}`).query({ folder: '/test/other' });

      expect(response.status).toBe(200);
      expect(mockedGetVideoByFilePath).not.toHaveBeenCalled();
      expect(mockedGetVideoFilePath).toHaveBeenCalledWith(filename, '/test/other');
    });

    it('rejects a folder query param that is not configured', async () => {
      const response = await request(app).get('/api/videos/file/test.mp4').query({ folder: '/etc' });

      expect(response.status).toBe(403);
      expect(mockedGetVideoFilePath).not.toHaveBeenCalled();
    });

    it('returns 404 instead of falling back to a guessed folder when the file is not indexed', async () => {
      const filename = 'unindexed.mp4';
      mockedGetVideoByFilePath.mockResolvedValue(null);

      const response = await request(app).get(`/api/videos/file/${filename}`);

      expect(response.status).toBe(404);
      expect(response.body).toEqual({ error: 'File not found' });
      expect(mockedGetVideoFilePath).not.toHaveBeenCalled();
    });

    it('returns 404 when the Elasticsearch lookup fails (no guessed fallback)', async () => {
      const filename = 'test.mp4';
      mockedGetVideoByFilePath.mockRejectedValue(new Error('ES down'));

      const response = await request(app).get(`/api/videos/file/${filename}`);

      expect(response.status).toBe(404);
      expect(response.body).toEqual({ error: 'File not found' });
      expect(mockedGetVideoFilePath).not.toHaveBeenCalled();
    });
  });

  /** The index document both summary routes resolve */
  const SUMMARY_VIDEO: VideoListItem = {
    baseName: '20231201_TestVideo',
    videoId: 'testVideoId', // 11 characters to match YouTube ID pattern
    title: 'Test Video',
    description: 'A test video',
    videoPath: '20231201_TestVideo.mp4',
    thumbnailPath: '20231201_TestVideo.webp',
    folderPath: '/test/videos',
    comments: [],
    subtitlePath: '20231201_TestVideo.vtt',
  };

  describe('GET /api/videos/:identifier/summary', () => {
    beforeEach(() => {
      vi.clearAllMocks();
      mockedGetVideoByVideoId.mockResolvedValue(null);
      mockedGetVideoByBaseName.mockResolvedValue(null);
    });

    it('reads the stored summary and never generates', async () => {
      mockedGetVideoByBaseName.mockResolvedValue(SUMMARY_VIDEO);
      mockedReadCachedSummary.mockResolvedValue({ summary: 'Stored summary', truncated: false });

      const response = await request(app).get('/api/videos/20231201_TestVideo/summary');

      expect(response.status).toBe(200);
      expect(VideoSummaryResponseSchema.parse(response.body)).toEqual({ status: 'ready', summary: 'Stored summary' });
      expect(mockedReadCachedSummary).toHaveBeenCalledWith({
        folderPath: '/test/videos',
        baseName: '20231201_TestVideo',
        subtitlePath: '20231201_TestVideo.vtt',
      });
      expect(mockedGenerateSummary).not.toHaveBeenCalled();
    });

    it('answers status none, never a 503, with canGenerate from the provider configuration', async () => {
      mockedGetVideoByBaseName.mockResolvedValue(SUMMARY_VIDEO);
      mockedReadCachedSummary.mockResolvedValue(null);
      mockedCanGenerateSummary.mockReturnValue(true);

      const offered = await request(app).get('/api/videos/20231201_TestVideo/summary');

      expect(offered.status).toBe(200);
      expect(offered.body).toEqual({ status: 'none', canGenerate: true });

      mockedCanGenerateSummary.mockReturnValue(false);
      const unconfigured = await request(app).get('/api/videos/20231201_TestVideo/summary');

      expect(unconfigured.status).toBe(200);
      expect(unconfigured.body).toEqual({ status: 'none', canGenerate: false });
      expect(mockedGenerateSummary).not.toHaveBeenCalled();
    });

    it('reads the stored summary by videoId', async () => {
      mockedGetVideoByVideoId.mockResolvedValue(SUMMARY_VIDEO);
      mockedReadCachedSummary.mockResolvedValue({ summary: 'Summary', truncated: false });

      const response = await request(app).get('/api/videos/testVideoId/summary');

      expect(response.status).toBe(200);
      expect(mockedGetVideoByVideoId).toHaveBeenCalledWith('testVideoId');
    });

    it('includes the truncated flag of a stored summary', async () => {
      mockedGetVideoByBaseName.mockResolvedValue(SUMMARY_VIDEO);
      mockedReadCachedSummary.mockResolvedValue({ summary: 'Cut', truncated: true });

      const response = await request(app).get('/api/videos/20231201_TestVideo/summary');

      expect(response.status).toBe(200);
      expect(response.body).toEqual({ status: 'ready', summary: 'Cut', truncated: true });
    });

    it('should return 404 when video is not found', async () => {
      mockedGetVideoByBaseName.mockResolvedValue(null);
      mockedGetVideoByVideoId.mockResolvedValue(null);

      const response = await request(app).get('/api/videos/nonexistent/summary');

      expect(response.status).toBe(404);
      expect(response.body).toEqual({ error: 'Video not found' });
      expect(mockedReadCachedSummary).not.toHaveBeenCalled();
    });

    it('should return 404 when video has no subtitlePath', async () => {
      const { subtitlePath: _subtitlePath, ...videoWithoutSubtitle } = SUMMARY_VIDEO;
      mockedGetVideoByBaseName.mockResolvedValue(videoWithoutSubtitle);

      const response = await request(app).get('/api/videos/20231201_TestVideo/summary');

      expect(response.status).toBe(404);
      expect(response.body).toEqual({ error: 'Subtitle not found' });
      expect(mockedReadCachedSummary).not.toHaveBeenCalled();
    });
  });

  describe('POST /api/videos/:identifier/summary', () => {
    beforeEach(() => {
      vi.clearAllMocks();
      mockedGetVideoByVideoId.mockResolvedValue(null);
      mockedGetVideoByBaseName.mockResolvedValue(null);
    });

    it('generates through the service and answers ready', async () => {
      mockedGetVideoByBaseName.mockResolvedValue(SUMMARY_VIDEO);
      mockedGenerateSummary.mockResolvedValue({ summary: 'Generated summary', truncated: false });

      // No body and no Content-Type, as the button sends it: no 415
      const response = await request(app).post('/api/videos/20231201_TestVideo/summary');

      expect(response.status).toBe(200);
      expect(VideoSummaryReadySchema.parse(response.body)).toEqual({ status: 'ready', summary: 'Generated summary' });
      expect(mockedGenerateSummary).toHaveBeenCalledWith({
        folderPath: '/test/videos',
        baseName: '20231201_TestVideo',
        subtitlePath: '20231201_TestVideo.vtt',
      });
      expect(mockedReadCachedSummary).not.toHaveBeenCalled();
    });

    it('generates by videoId', async () => {
      mockedGetVideoByVideoId.mockResolvedValue(SUMMARY_VIDEO);
      mockedGenerateSummary.mockResolvedValue({ summary: 'Summary', truncated: false });

      const response = await request(app).post('/api/videos/testVideoId/summary');

      expect(response.status).toBe(200);
      expect(mockedGetVideoByVideoId).toHaveBeenCalledWith('testVideoId');
    });

    it('includes the truncated flag when the service reports it', async () => {
      mockedGetVideoByBaseName.mockResolvedValue(SUMMARY_VIDEO);
      mockedGenerateSummary.mockResolvedValue({ summary: 'Cut', truncated: true });

      const response = await request(app).post('/api/videos/20231201_TestVideo/summary');

      expect(response.status).toBe(200);
      expect(response.body).toEqual({ status: 'ready', summary: 'Cut', truncated: true });
    });

    it('answers 503 with a distinct message when no summary provider is configured', async () => {
      mockedGetVideoByBaseName.mockResolvedValue(SUMMARY_VIDEO);
      mockedGenerateSummary.mockRejectedValue(
        new SummaryUnavailableError('OPENAI_API_KEY or DEEPSEEK_API_KEY environment variable is required'),
      );

      const response = await request(app).post('/api/videos/20231201_TestVideo/summary');

      expect(response.status).toBe(503);
      expect(response.body).toEqual({
        error: 'Summaries are disabled — set OPENAI_API_KEY or DEEPSEEK_API_KEY on the server',
      });
    });

    it('answers a provider it cannot reach with a 500 of its own, never the Elasticsearch outage', async () => {
      // The openai client package wraps the socket error in a cause chain, the
      // shape the error handler reads as an unreachable Elasticsearch cluster:
      // that answered 503 with the outage code and refused every index read for
      // the next few seconds
      mockedGetVideoByBaseName.mockResolvedValue(SUMMARY_VIDEO);
      const socket = Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:59321'), { code: 'ECONNREFUSED' });
      mockedGenerateSummary.mockRejectedValue(
        new Error('Connection error.', { cause: new TypeError('fetch failed', { cause: socket }) }),
      );

      const response = await request(app).post('/api/videos/20231201_TestVideo/summary');

      expect(response.status).toBe(500);
      expect(response.body).toEqual({ error: 'Summary generation failed' });
      expect(noteElasticsearchUnavailable).not.toHaveBeenCalled();
    });

    it('should return 404 when video is not found', async () => {
      mockedGetVideoByBaseName.mockResolvedValue(null);
      mockedGetVideoByVideoId.mockResolvedValue(null);

      const response = await request(app).post('/api/videos/nonexistent/summary');

      expect(response.status).toBe(404);
      expect(response.body).toEqual({ error: 'Video not found' });
      expect(mockedGenerateSummary).not.toHaveBeenCalled();
    });

    it('should return 404 when video has no subtitlePath', async () => {
      const { subtitlePath: _subtitlePath, ...videoWithoutSubtitle } = SUMMARY_VIDEO;
      mockedGetVideoByBaseName.mockResolvedValue(videoWithoutSubtitle);

      const response = await request(app).post('/api/videos/20231201_TestVideo/summary');

      expect(response.status).toBe(404);
      expect(response.body).toEqual({ error: 'Subtitle not found' });
      expect(mockedGenerateSummary).not.toHaveBeenCalled();
    });

    it('turns a failing service into a 500', async () => {
      mockedGetVideoByBaseName.mockResolvedValue(SUMMARY_VIDEO);
      mockedGenerateSummary.mockRejectedValue(new Error('OpenAI API error'));

      const response = await request(app).post('/api/videos/20231201_TestVideo/summary');

      expect(response.status).toBe(500);
      expect(response.body).toEqual({ error: 'Summary generation failed' });
    });
  });

  describe('GET /api/videos/:identifier/details', () => {
    /** The index document findVideo answers with, every field the details show filled in */
    const mockVideo: VideoListItem = {
      baseName: '20231201_TestVideo',
      videoId: 'testVideoId', // 11 characters to match YouTube ID pattern
      title: 'Test Video Title',
      description: 'Test Description',
      videoPath: '20231201_TestVideo.mp4',
      thumbnailPath: '20231201_TestVideo.webp',
      folderPath: '/test/videos',
      uploadDate: '20231201',
      viewCount: 1000,
      likeCount: 50,
      channelName: 'Test Channel',
      subtitlePath: '20231201_TestVideo.vtt',
    };

    beforeEach(() => {
      vi.clearAllMocks();
      // Reset mocks to return null by default
      mockedGetVideoByVideoId.mockResolvedValue(null);
      mockedGetVideoByBaseName.mockResolvedValue(null);
      mockedLoadCommentTree.mockResolvedValue([]);
    });

    it('builds the details from the index document without opening the info.json', async () => {
      mockedGetVideoByBaseName.mockResolvedValue({
        ...mockVideo,
        title: 'Test Video',
        description: 'A test video',
      });

      const response = await request(app).get(`/api/videos/${mockVideo.baseName}/details`);

      expect(response.status).toBe(200);
      expect(VideoDetailsResponseSchema.parse(response.body).details).toMatchObject({
        title: 'Test Video',
        description: 'A test video',
        uploadDate: '20231201',
        viewCount: 1000,
        likeCount: 50,
        channelName: 'Test Channel',
      });
      expect(mockedFs.readFile).not.toHaveBeenCalled();
      expect(mockedFs.access).not.toHaveBeenCalled();
    });

    it('should return video details (by baseName)', async () => {
      const baseName = '20231201_TestVideo';

      mockedGetVideoByBaseName.mockResolvedValue(mockVideo);

      const response = await request(app).get(`/api/videos/${baseName}/details`);

      expect(response.status).toBe(200);
      expect(VideoDetailsResponseSchema.parse(response.body).details).toMatchObject({
        title: 'Test Video Title',
        description: 'Test Description',
        uploadDate: '20231201',
        viewCount: 1000,
        likeCount: 50,
        channelName: 'Test Channel',
        comments: [],
        commentCount: 0,
        folderPath: mockVideo.folderPath,
        videoPath: mockVideo.videoPath,
        thumbnailPath: mockVideo.thumbnailPath,
        subtitlePath: mockVideo.subtitlePath,
      });
      expect(mockedGetVideoByBaseName).toHaveBeenCalledWith(baseName);
      expect(mockedLoadCommentTree).toHaveBeenCalledWith(mockVideo.folderPath, baseName);
    });

    it('should return video details (by videoId)', async () => {
      const videoId = 'testVideoId'; // 11 characters to match YouTube ID pattern

      mockedGetVideoByVideoId.mockResolvedValue(mockVideo);

      const response = await request(app).get(`/api/videos/${videoId}/details`);

      expect(response.status).toBe(200);
      expect(response.body.details).toMatchObject({
        title: 'Test Video Title',
        description: 'Test Description',
        uploadDate: '20231201',
        viewCount: 1000,
        likeCount: 50,
        channelName: 'Test Channel',
        comments: [],
        commentCount: 0,
        folderPath: mockVideo.folderPath,
        videoPath: mockVideo.videoPath,
        thumbnailPath: mockVideo.thumbnailPath,
        subtitlePath: mockVideo.subtitlePath,
      });
      expect(mockedGetVideoByVideoId).toHaveBeenCalledWith(videoId);
      expect(mockedLoadCommentTree).toHaveBeenCalledWith(mockVideo.folderPath, mockVideo.baseName);
    });

    it('returns only the first page of comments in details', async () => {
      const baseName = '20231201_TestVideo';
      const many = Array.from({ length: 120 }, (_, i) => ({
        id: `c${i}`,
        text: `comment ${i}`,
      })) as CommentWithReplies[];

      mockedGetVideoByBaseName.mockResolvedValue(mockVideo);
      mockedLoadCommentTree.mockResolvedValue(many);

      const response = await request(app).get(`/api/videos/${baseName}/details`);

      expect(response.status).toBe(200);
      expect(response.body.details.comments).toHaveLength(50);
      expect(response.body.details.commentCount).toBe(120);
    });

    it('paginates the comment tree', async () => {
      const baseName = '20231201_TestVideo';
      const many = Array.from({ length: 120 }, (_, i) => ({
        id: `c${i}`,
        text: `comment ${i}`,
      })) as CommentWithReplies[];

      mockedGetVideoByBaseName.mockResolvedValueOnce(mockVideo).mockResolvedValueOnce(mockVideo);
      mockedLoadCommentTree.mockResolvedValue(many);

      const first = await request(app).get(`/api/videos/${baseName}/comments?offset=0&limit=50`);
      expect(first.status).toBe(200);
      expect(CommentsResponseSchema.parse(first.body)).toEqual({
        comments: many.slice(0, 50),
        totalCount: 120,
        offset: 0,
      });

      const second = await request(app).get(`/api/videos/${baseName}/comments?offset=50`);
      expect(second.status).toBe(200);
      expect(second.body.comments).toHaveLength(50);
      expect(second.body.comments[0]?.id).toBe('c50');
      expect(second.body.totalCount).toBe(120);

      expect((await request(app).get('/api/videos/nope/comments')).status).toBe(404);
    });

    it('lists every subtitle file of the video with its language', async () => {
      const baseName = '20231201_TestVideo';

      mockedGetVideoByBaseName.mockResolvedValue(mockVideo);
      mockedFs.readdir.mockResolvedValue([
        '20231201_TestVideo.pl.vtt',
        '20231201_TestVideo.en.vtt',
        '20231201_OtherVideo.en.vtt',
        '20231201_TestVideo.en.json',
      ] as never);

      const response = await request(app).get(`/api/videos/${baseName}/details`);

      expect(response.status).toBe(200);
      expect(response.body.details.subtitles).toEqual([
        { path: '20231201_TestVideo.en.vtt', lang: 'en' },
        { path: '20231201_TestVideo.pl.vtt', lang: 'pl' },
      ]);
    });

    it('never offers the tracks of a sibling video whose stem extends this one', async () => {
      // "Part 1.5" keeps its dot in an older <upload_date>_<title> name, so
      // its captions start with the stem of "Part 1"
      const baseName = '20240101_Part_1';

      mockedGetVideoByBaseName.mockResolvedValue({ ...mockVideo, baseName, subtitlePath: `${baseName}.en.vtt` });
      mockedFs.readdir.mockResolvedValue([
        '20240101_Part_1.info.json',
        '20240101_Part_1.mp4',
        '20240101_Part_1.en.vtt',
        '20240101_Part_1.5.info.json',
        '20240101_Part_1.5.mp4',
        '20240101_Part_1.5.pl.vtt',
        '20240101_Part_1.5.en.vtt',
        '20240101_Part_1.5.vtt',
      ] as never);

      const response = await request(app).get(`/api/videos/${baseName}/details`);

      expect(response.status).toBe(200);
      expect(response.body.details.subtitles).toEqual([{ path: '20240101_Part_1.en.vtt', lang: 'en' }]);
    });

    it('should build comment tree from comments', async () => {
      const baseName = '20231201_TestVideo';
      const mockTree: CommentWithReplies[] = [
        { id: '1', text: 'Comment 1', replies: [{ id: '2', text: 'Comment 2' }] },
      ];

      mockedGetVideoByBaseName.mockResolvedValue(mockVideo);
      mockedLoadCommentTree.mockResolvedValue(mockTree);

      const response = await request(app).get(`/api/videos/${baseName}/details`);

      expect(response.status).toBe(200);
      expect(mockedLoadCommentTree).toHaveBeenCalledWith(mockVideo.folderPath, baseName);
      expect(response.body.details.comments).toEqual(mockTree);
      expect(response.body.details.commentCount).toBe(mockTree.length);
    });

    it('should return 404 when video is not found', async () => {
      const baseName = 'nonexistent';

      mockedGetVideoByBaseName.mockResolvedValue(null);
      mockedGetVideoByVideoId.mockResolvedValue(null);

      const response = await request(app).get(`/api/videos/${baseName}/details`);

      expect(response.status).toBe(404);
      expect(response.body).toEqual({ error: 'Video not found' });
    });

    it('should return 404 when info.json file does not exist', async () => {
      const baseName = '20231201_TestVideo';

      mockedGetVideoByBaseName.mockResolvedValue(mockVideo);
      // The comment store answers null for an info.json that is not there
      mockedLoadCommentTree.mockResolvedValue(null);

      const response = await request(app).get(`/api/videos/${baseName}/details`);

      expect(response.status).toBe(404);
      expect(response.body).toEqual({ error: 'Video details not found' });
    });

    it('should return 500 for invalid JSON in info.json', async () => {
      const baseName = '20231201_TestVideo';

      mockedGetVideoByBaseName.mockResolvedValue(mockVideo);
      mockedLoadCommentTree.mockRejectedValue(new SyntaxError('Unexpected token i in JSON at position 0'));

      const response = await request(app).get(`/api/videos/${baseName}/details`);

      expect(response.status).toBe(500);
      expect(response.body).toEqual({
        error: 'Invalid JSON format in video metadata',
        message: 'The video metadata file is corrupted or invalid',
      });
    });

    it('should handle file read errors', async () => {
      const baseName = '20231201_TestVideo';
      const error = new Error('Permission denied');

      mockedGetVideoByBaseName.mockResolvedValue(mockVideo);
      mockedLoadCommentTree.mockRejectedValue(error);

      const response = await request(app).get(`/api/videos/${baseName}/details`);

      expect(response.status).toBe(500);
      expect(response.body).toEqual({
        error: 'Internal server error',
      });
    });

    it('should handle errors when getVideoByBaseName fails', async () => {
      const baseName = '20231201_TestVideo';
      const error = new Error('Failed to load video');

      mockedGetVideoByBaseName.mockRejectedValue(error);

      const response = await request(app).get(`/api/videos/${baseName}/details`);

      expect(response.status).toBe(500);
      expect(response.body).toEqual({
        error: 'Internal server error',
      });
    });

    it('should use comments.length as fallback for commentCount', async () => {
      const baseName = '20231201_TestVideo';
      const mockTree: CommentWithReplies[] = [{ id: '1', text: 'Comment 1' }];

      mockedGetVideoByBaseName.mockResolvedValue(mockVideo);
      mockedLoadCommentTree.mockResolvedValue(mockTree);

      const response = await request(app).get(`/api/videos/${baseName}/details`);

      expect(response.status).toBe(200);
      expect(response.body.details.commentCount).toBe(mockTree.length);
    });

    it('should handle missing optional fields gracefully', async () => {
      const baseName = '20231201_TestVideo';
      // A document holds only what its info.json had: here no description,
      // date, counts, channel or media path
      const minimalVideo: VideoListItem = { baseName, title: 'Minimal Video', folderPath: '/test/videos' };

      mockedGetVideoByBaseName.mockResolvedValue(minimalVideo);

      const response = await request(app).get(`/api/videos/${baseName}/details`);

      expect(response.status).toBe(200);
      expect(VideoDetailsResponseSchema.parse(response.body).details).toEqual({
        title: 'Minimal Video',
        description: '',
        uploadDate: '',
        viewCount: 0,
        likeCount: 0,
        channelName: '',
        comments: [],
        commentCount: 0,
        videoPath: '',
        subtitles: [],
        folderPath: '/test/videos',
      });
    });
  });
});
