import type { VideoSummaryResponse } from '@videodeck/shared/api';

export interface VideoSummaryState {
  summary: string | null;
  /** The subtitles were cut to the model's input budget, or a POST's answer stopped at its output limit */
  truncated: boolean;
  /** Nothing is stored and the server could make it: the button */
  canGenerate: boolean;
  /** The read on mount runs */
  loading: boolean;
  /** The POST runs */
  generating: boolean;
  error: string | null;
}

export const VideoSummaryActionType = {
  FETCH_SUMMARY_START: 'FETCH_SUMMARY_START',
  GENERATE_SUMMARY_START: 'GENERATE_SUMMARY_START',
  FETCH_SUMMARY_SUCCESS: 'FETCH_SUMMARY_SUCCESS',
  FETCH_SUMMARY_ERROR: 'FETCH_SUMMARY_ERROR',
  RESET: 'RESET',
} as const;
export type VideoSummaryActionType = (typeof VideoSummaryActionType)[keyof typeof VideoSummaryActionType];

export type VideoSummaryAction =
  | { type: 'FETCH_SUMMARY_START' }
  | { type: 'GENERATE_SUMMARY_START' }
  | { type: 'FETCH_SUMMARY_SUCCESS'; payload: VideoSummaryResponse }
  | { type: 'FETCH_SUMMARY_ERROR'; payload: string }
  | { type: 'RESET' };

export const initialState: VideoSummaryState = {
  summary: null,
  truncated: false,
  canGenerate: false,
  loading: false,
  generating: false,
  error: null,
};

/** What an answer of either request leaves on screen */
function answered(payload: VideoSummaryResponse): VideoSummaryState {
  if (payload.status === 'ready') {
    return { ...initialState, summary: payload.summary, truncated: payload.truncated === true };
  }
  return { ...initialState, canGenerate: payload.canGenerate };
}

export function videoSummaryReducer(state: VideoSummaryState, action: VideoSummaryAction): VideoSummaryState {
  switch (action.type) {
    case VideoSummaryActionType.FETCH_SUMMARY_START:
      return {
        ...state,
        loading: true,
        error: null,
      };
    case VideoSummaryActionType.GENERATE_SUMMARY_START:
      return {
        ...state,
        generating: true,
        error: null,
      };
    case VideoSummaryActionType.FETCH_SUMMARY_SUCCESS:
      return answered(action.payload);
    case VideoSummaryActionType.FETCH_SUMMARY_ERROR:
      // The offer stays, so a failed click can be retried
      return {
        ...state,
        loading: false,
        generating: false,
        error: action.payload,
      };
    case VideoSummaryActionType.RESET:
      return initialState;
    default:
      return state;
  }
}
