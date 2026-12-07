export const DESKTOP_VIEW_IDS = [
  'get_started',
  'task',
  'accounts',
  'planner',
  'general',
  'phone',
  'data',
  'advanced',
] as const;

export type DesktopViewId = typeof DESKTOP_VIEW_IDS[number];
