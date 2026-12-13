export const dashboardSmokePlan = {
  steps: [
    { action: 'visible', selector: 'nav[aria-label="Main navigation"]' },
    { action: 'enabled', selector: '.new-run' },
    { action: 'click', selector: '.new-run' },
    { action: 'visible', selector: 'dialog textarea[name="task"]' },
    { action: 'press', selector: 'dialog textarea[name="task"]', key: 'Escape' },
    { action: 'hidden', selector: 'dialog' },
  ],
};

export const backgroundSmokePlan = {
  steps: [
    { action: 'attribute', selector: 'input[aria-valuetext][type="range"]', name: 'aria-valuetext', equals: 'Meadow' },
    { action: 'press', selector: 'input[aria-valuetext][type="range"]', key: 'ArrowRight' },
    { action: 'attribute', selector: 'input[aria-valuetext][type="range"]', name: 'aria-valuetext', equals: 'Shrine' },
  ],
};

export type SmokeResult = {
  passed: boolean;
  detail: string;
  steps: { action: string; selector: string; passed: boolean; detail?: string }[];
  screenshot?: string;
};
