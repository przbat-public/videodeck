import type { VideoSummaryResponse } from '@videodeck/shared/api';

export interface VideoSummaryState {
  summary: string | null;
  /**
   * The subtitles were cut to fit the AI model's input limit, or the model's
   * answer to a POST stopped at its output limit
   */
  truncated: boolean;
  /** No summary is stored and the server could make one, so the "Generate summary" button shows */
  canGenerate: boolean;
  /** The GET that runs when the page opens is in progress */
  loading: boolean;
  /** The POST that makes the summary is in progress */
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

/** What the section shows after an answer to either request, the GET or the POST */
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
      // canGenerate keeps its value, so the button stays and a failed click can be retried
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
