import { VideoSummaryReadySchema, VideoSummaryResponseSchema } from '@videodeck/shared/schemas';
import type { Dispatch } from 'react';
import { useCallback, useEffect, useReducer, useRef } from 'react';
import i18n from '../i18n';
import type { VideoSummaryAction, VideoSummaryState } from '../reducers/videoSummaryReducer';
import { initialState, VideoSummaryActionType, videoSummaryReducer } from '../reducers/videoSummaryReducer';
import { ApiRequestError, apiGet, apiSend } from '../utils/apiClient';
import type { ApiFailure } from '../utils/apiFailure';

/** Where this video's summary is read and made, and the signal that ends both with the page */
interface SummaryTarget {
  path: string;
  signal: AbortSignal;
}

/** The guard's refusals: the API token (401), the page's origin (403) and the rate limit (429) */
const GUARD_STATUSES: ReadonlySet<number> = new Set([401, 403, 429]);

/**
 * A refused POST: the missing key on the 503 that says so, the guard's own
 * text for its refusals (it names the setting a 401 or 403 needs), as the
 * other writes show it, and the generic failure otherwise (a 503 with
 * Elasticsearch down included)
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

/** The read on mount: the stored summary, or whether the button may offer one */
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
      return; // unmounted / superseded: nothing to report
    }
    // A 404 means no video or no subtitle file behind it: nothing to summarize, not an error
    dispatch(
      err instanceof ApiRequestError && err.status === 404
        ? { type: VideoSummaryActionType.RESET }
        : { type: VideoSummaryActionType.FETCH_SUMMARY_ERROR, payload: i18n.t('errors.loadSummary') },
    );
  }
}

/** The button's bodiless POST: the summary it made, or why it failed */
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
      return; // unmounted / superseded: nothing to report
    }
    dispatch({
      type: VideoSummaryActionType.FETCH_SUMMARY_ERROR,
      payload: err instanceof ApiRequestError ? err.message : i18n.t('video.summaryFailed'),
    });
  }
}

interface UseVideoSummaryResult {
  state: VideoSummaryState;
  /** Ask the server to make the summary (the button); a page view never does */
  generate: () => void;
}

/**
 * The AI summary of a video. The mount only reads (GET): a stored summary
 * shows at once, and without one the state says whether the server could make
 * it. Only generate() makes one, with a bodiless POST. Progress and failures
 * stay in the state for the section to show; no toasts.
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
