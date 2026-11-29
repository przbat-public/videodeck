import { VideoSummaryReadySchema, VideoSummaryResponseSchema } from '@videodeck/shared/schemas';
import type { Dispatch } from 'react';
import { useCallback, useEffect, useReducer, useRef } from 'react';
import i18n from '../i18n';
import type { VideoSummaryAction, VideoSummaryState } from '../reducers/videoSummaryReducer';
import { initialState, VideoSummaryActionType, videoSummaryReducer } from '../reducers/videoSummaryReducer';
import { ApiRequestError, apiGet, apiSend } from '../utils/apiClient';
import type { ApiFailure } from '../utils/apiFailure';

/**
 * This video's summary path, used by the GET and the POST, and the abort
 * signal that cancels both when the page closes or moves to another video
 */
interface SummaryTarget {
  path: string;
  signal: AbortSignal;
}

/**
 * Refusals that come before any route under /api: 401 for a missing or wrong
 * API token and 403 for an untrusted page origin, both from the access check,
 * and 429 from the rate limit once it is reached
 */
const GUARD_STATUSES: ReadonlySet<number> = new Set([401, 403, 429]);

/**
 * The message for a failed POST. A 503 that is not about Elasticsearch means
 * no AI provider key is set, and the message names the keys. A refusal with
 * one of those statuses shows the server's own text, the way the app's other
 * write requests show it, since that text names the setting a 401 or 403
 * needs. Everything else, a 503 with Elasticsearch down included, gets the
 * generic failure message.
 */
function generateFailure(failure: ApiFailure, status: number): string {
  if (status === 503 && !failure.elasticsearchDown) {
    return i18n.t('video.summaryUnavailable');
  }
  if (GUARD_STATUSES.has(status)) {
    return failure.message ?? i18n.t('video.summaryFailed');
  }
  return i18n.t('video.summaryFailed');
}

/** The GET when the page opens: the stored summary, or whether the "Generate summary" button should show */
async function readSummary(target: SummaryTarget, dispatch: Dispatch<VideoSummaryAction>): Promise<void> {
  dispatch({ type: VideoSummaryActionType.FETCH_SUMMARY_START });
  try {
    const answer = await apiGet(target.path, VideoSummaryResponseSchema, {
      signal: target.signal,
      failureMessage: () => i18n.t('errors.loadSummary'),
    });
    dispatch({ type: VideoSummaryActionType.FETCH_SUMMARY_SUCCESS, payload: answer });
  } catch (err) {
    if (target.signal.aborted) {
      return; // the page closed or moved to another video: nothing to report
    }
    // A 404 means the server knows no such video, or the video has no
    // subtitle file: nothing to summarize, not an error
    dispatch(
      err instanceof ApiRequestError && err.status === 404
        ? { type: VideoSummaryActionType.RESET }
        : { type: VideoSummaryActionType.FETCH_SUMMARY_ERROR, payload: i18n.t('errors.loadSummary') },
    );
  }
}

/** The POST the button sends, with no body: the summary it made, or why it failed */
async function postSummary(target: SummaryTarget, dispatch: Dispatch<VideoSummaryAction>): Promise<void> {
  dispatch({ type: VideoSummaryActionType.GENERATE_SUMMARY_START });
  try {
    const answer = await apiSend('POST', target.path, VideoSummaryReadySchema, undefined, {
      signal: target.signal,
      failureMessage: generateFailure,
    });
    dispatch({ type: VideoSummaryActionType.FETCH_SUMMARY_SUCCESS, payload: answer });
  } catch (err) {
    if (target.signal.aborted) {
      return; // the page closed or moved to another video: nothing to report
    }
    dispatch({
      type: VideoSummaryActionType.FETCH_SUMMARY_ERROR,
      payload: err instanceof ApiRequestError ? err.message : i18n.t('video.summaryFailed'),
    });
  }
}

interface UseVideoSummaryResult {
  state: VideoSummaryState;
  /** Asks the server to make the summary. Only the button calls it; opening the page never does */
  generate: () => void;
}

/**
 * The AI summary of a video. When the page opens, the hook only reads (a
 * GET): a stored summary shows at once, and without one the state says
 * whether the server could make it. Only generate() makes one, with a POST
 * that has no body. Progress and failures stay in the state for the summary
 * section to show, not in toast pop-ups.
 */
export function useVideoSummary(baseName: string | undefined, subtitlePath: string | undefined): UseVideoSummaryResult {
  const [state, dispatch] = useReducer(videoSummaryReducer, initialState);
  const targetRef = useRef<SummaryTarget | null>(null);

  useEffect(() => {
    if (!baseName || !subtitlePath) {
      return;
    }
    const controller = new AbortController();
    const current = { path: `/api/videos/${encodeURIComponent(baseName)}/summary`, signal: controller.signal };
    targetRef.current = current;
    void readSummary(current, dispatch);
    return () => {
      controller.abort();
      targetRef.current = null;
    };
  }, [baseName, subtitlePath]);

  const generate = useCallback((): void => {
    if (targetRef.current !== null) {
      void postSummary(targetRef.current, dispatch);
    }
  }, []);

  return { state, generate };
}
