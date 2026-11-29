import {
  ChannelVideoSchema,
  CommentWithRepliesSchema,
  EnqueueJobsResponseSchema,
  FolderSummariesResponseSchema,
  QueueJobSchema,
  SearchResponseSchema,
  VideoCommentSchema,
  VideoDetailsResponseSchema,
  VideoSummaryReadySchema,
  VideoSummaryResponseSchema,
} from '@videodeck/shared/schemas';

/**
 * The schemas are the contract: this suite pins them against realistic
 * fixtures (real yt-dlp shapes) and representative API bodies.
 */

const videoComment = {
  id: 'Ugx1',
  text: 'Text',
  like_count: 3,
  author: 'FishFan',
  author_id: '@fishfan',
  author_is_uploader: false,
  author_is_verified: false,
  author_url: 'http://www.youtube.com/@fishfan',
  is_favorited: false,
  _time_text: '19 years ago',
  timestamp: 1146400000,
  is_pinned: false,
  parent: 'root',
};

const queueJob = {
  id: 'job-1',
  folderPath: '/videos/a',
  videoId: 'v1',
  videoUrl: 'https://yt/v1',
  type: 'download',
  status: 'running',
  log: ['[download] 10%'],
  logLineCount: 1,
  createdAt: '2025-01-01T00:00:00.000Z',
};

describe('fixture compatibility (real yt-dlp shapes)', () => {
  it('accepts the comment shape real info.json files carry', () => {
    expect(VideoCommentSchema.parse(videoComment)).toEqual(videoComment);
  });

  it('accepts flat list.json entries', () => {
    const entry = {
      id: 'yf__frUKreI',
      title: 'Walksnail Ascent Firmware Update How-To',
      url: 'https://www.youtube.com/watch?v=yf__frUKreI',
    };
    expect(ChannelVideoSchema.parse(entry)).toEqual(entry);
  });

  it('accepts a queue job snapshot', () => {
    expect(QueueJobSchema.parse(queueJob)).toEqual(queueJob);
  });
});

describe('response shapes', () => {
  it('accepts a search response', () => {
    const body = {
      videos: [
        {
          baseName: '20240101_Video',
          title: 'Title',
          description: 'Desc',
          videoPath: '20240101_Video.mp4',
          thumbnailPath: '20240101_Video.webp',
          folderPath: '/videos/a',
          comments: [],
        },
      ],
      totalCount: 1,
    };
    expect(SearchResponseSchema.parse(body)).toEqual(body);
  });

  it('accepts video details with a nested comment tree and passthrough extras', () => {
    const body = {
      details: {
        title: 'T',
        description: 'D',
        uploadDate: '20240101',
        viewCount: 1,
        likeCount: 0,
        channelName: 'C',
        comments: [
          {
            id: 'c1',
            text: 'root',
            like_count: 2,
            replies: [{ id: 'c2', text: 'reply', arbitrary_field: 'kept' }],
          },
        ],
        commentCount: 1,
        videoPath: 'v.mp4',
        thumbnailPath: 'v.webp',
        subtitles: [{ path: 'v.en.vtt', lang: 'en' }],
        folderPath: '/videos/a',
      },
    };
    const parsed = VideoDetailsResponseSchema.parse(body);
    expect(parsed.details.comments[0]?.replies?.[0]?.arbitrary_field).toBe('kept');
    expect(parsed.details.subtitles).toEqual([{ path: 'v.en.vtt', lang: 'en' }]);
  });

  it('accepts a search item and details without thumbnailPath', () => {
    // A video downloaded without a thumbnail is indexed all the same, and the
    // client parses whole pages: one such item used to fail the page
    const search = {
      videos: [{ baseName: 'a', title: 'Bez miniatury', videoPath: 'a.mp4', folderPath: '/videos/a' }],
      totalCount: 1,
    };
    expect(SearchResponseSchema.parse(search)).toEqual(search);

    const details = {
      details: {
        title: 'Bez miniatury',
        description: '',
        uploadDate: '20240101',
        viewCount: 0,
        likeCount: 0,
        channelName: 'C',
        comments: [],
        commentCount: 0,
        videoPath: 'a.mp4',
        subtitles: [],
        folderPath: '/videos/a',
      },
    };
    expect(VideoDetailsResponseSchema.parse(details)).toEqual(details);
  });

  it('accepts a nested comment tree', () => {
    const tree = { id: 'c1', text: 'root', replies: [{ id: 'c2', text: 'child' }] };
    expect(CommentWithRepliesSchema.parse(tree)).toEqual(tree);
  });

  it('accepts an enqueue response', () => {
    const body = { jobs: [queueJob], skipped: [{ videoId: 'x', reason: 'not downloaded' }] };
    expect(EnqueueJobsResponseSchema.parse(body)).toEqual(body);
  });

  it('rejects a search response with a wrong shape', () => {
    expect(() => SearchResponseSchema.parse({ videos: 'nope', totalCount: 0 })).toThrow();
  });

  it('accepts a folder summaries response, with and without the newest date', () => {
    const body = {
      summaries: {
        '/videos/a': {
          videos: 40,
          downloaded: 2,
          notDownloaded: 38,
          stale: 1,
          newestUpdate: '2026-09-01T00:00:00.000Z',
        },
        '/videos/b': { videos: 0, downloaded: 0, notDownloaded: 0, stale: 0 },
      },
    };
    expect(FolderSummariesResponseSchema.parse(body)).toEqual(body);
  });

  it('rejects a folder summary with a negative or fractional count', () => {
    const summary = { videos: 1, downloaded: 0, notDownloaded: 1, stale: 0 };
    expect(() =>
      FolderSummariesResponseSchema.parse({ summaries: { '/videos/a': { ...summary, stale: -1 } } }),
    ).toThrow();
    expect(() =>
      FolderSummariesResponseSchema.parse({ summaries: { '/videos/a': { ...summary, videos: 1.5 } } }),
    ).toThrow();
  });

  it('reads a summary answer as ready or none by its status', () => {
    expect(VideoSummaryResponseSchema.parse({ status: 'ready', summary: 'Text', truncated: true })).toEqual({
      status: 'ready',
      summary: 'Text',
      truncated: true,
    });
    expect(VideoSummaryResponseSchema.parse({ status: 'none', canGenerate: false })).toEqual({
      status: 'none',
      canGenerate: false,
    });
    // The body a summary GET answered while it still generated summaries,
    // before it became read-only
    expect(VideoSummaryResponseSchema.safeParse({ summary: 'Text' }).success).toBe(false);
    expect(VideoSummaryResponseSchema.safeParse({ status: 'ready' }).success).toBe(false);
    expect(VideoSummaryReadySchema.safeParse({ status: 'none', canGenerate: true }).success).toBe(false);
  });
});
