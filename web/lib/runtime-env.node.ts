/** Node runtimes receive configuration through their process environment. */
export interface RuntimeEnv extends NodeJS.ProcessEnv {
  TYPESAFE_API_KEY?: string;
  TYPESAFE_MODEL?: string;
  GEMINI_API_KEY?: string;
  GEMINI_READER_MODEL?: string;
  GEMINI_THINKING_LEVEL?: string;
  RANK_PROVIDER?: string;
  VOYAGE_API_KEY?: string;
  VOYAGE_MODEL?: string;
  VOYAGE_DIMENSIONS?: string;
  INPUT_INTERPRETER?: string;
  INPUT_READER?: string;
  BIPLAN_PREVIEW_TESTING?: string;
  BETA_INVITE_CODE?: string;
  BIPLAN_LOCAL_EVENTS_PATH?: string;
  BIPLAN_LOCAL_ALLOW_STALE_SNAPSHOT?: string;
}

export const env: RuntimeEnv = process.env;
