import type { VideoSummaryReady, VideoSummaryResponse } from '@videodeck/shared/api';
import type { GeneratedSummary, GenerateSummaryInput } from '../../services/summaryService';
import {
  canGenerateSummary,
  generateSummary,
  readCachedSummary,
  SummaryUnavailableError,
} from '../../services/summaryService';
import { logger } from '../../utils/logger';
import { stripUndefined } from '../../utils/objectUtils';
import type { RouteHandler } from '../http';
import { findVideo } from './helpers';

/**
 * GET and POST /api/videos/:identifier/summary, by base name or video id.
 *
 * The GET only reads. A link or an image on any page the browser opens can
 * send a GET without an Origin header, so a page view must never start a paid
 * call to an AI provider. The GET answers the stored summary, or `none` with
 * whether a POST could make one. The POST makes the summary; a browser sends
 * it with an Origin header, which the access check in routes/http.ts judges.
 * The summary service does the caching, cleans the WebVTT subtitle text
 * (.vtt) and falls back from one model to the next; these handlers resolve the
 * video and turn the service's failures into responses.
 *
 * docs/API.md (POST /api/videos/:baseName/summary) draws the GET and the POST
 * as a sequence diagram.
 */

type SummaryTarget =
  | { found: true; input: GenerateSummaryInput }
  | { found: false; error: 'Video not found' | 'Subtitle not found' };

/** The files a summary of this video reads, or the 404 the request earns */
async function findSummaryTarget(identifier: string): Promise<SummaryTarget> {
  const video = await findVideo(identifier);
  if (!video) {
    return { found: false, error: 'Video not found' };
  }
  if (!video.subtitlePath) {
    return { found: false, error: 'Subtitle not found' };
  }
  return {
    found: true,
    input: { folderPath: video.folderPath, baseName: video.baseName, subtitlePath: video.subtitlePath },
  };
}

/** A summary as the API sends it: `truncated` only when true */
function readyBody({ summary, truncated }: GeneratedSummary): VideoSummaryReady {
  return stripUndefined<VideoSummaryReady>({ status: 'ready', summary, truncated: truncated ? true : undefined });
}

export const getSummary: RouteHandler<{ identifier: string }, VideoSummaryResponse> = async (req, res) => {
  const target = await findSummaryTarget(req.params.identifier);
  if (!target.found) {
    res.status(404).json({ error: target.error });
    return;
  }
  const cached = await readCachedSummary(target.input);
  if (cached) {
    res.json(readyBody(cached));
    return;
  }
  res.json({ status: 'none', canGenerate: canGenerateSummary() });
};

export const createSummary: RouteHandler<{ identifier: string }, VideoSummaryReady> = async (req, res) => {
  const target = await findSummaryTarget(req.params.identifier);
  if (!target.found) {
    res.status(404).json({ error: target.error });
    return;
  }
  try {
    res.json(readyBody(await generateSummary(target.input)));
  } catch (error) {
    if (error instanceof SummaryUnavailableError) {
      res.status(503).json({ error: 'Summaries are disabled — set OPENAI_API_KEY or DEEPSEEK_API_KEY on the server' });
      return;
    }
    // Answered here, not by the central error handler. When the server cannot
    // reach the AI provider, the error carries a socket error in its cause
    // chain, which that handler reads as Elasticsearch being down: it would
    // answer 503 and refuse index reads for a few seconds (FAIL_FAST_WINDOW_MS)
    logger.error(`Summary generation failed for ${req.params.identifier} [${String(res.locals.requestId)}]:`, error);
    res.status(500).json({ error: 'Summary generation failed' });
  }
};
