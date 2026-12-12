import { createPackageToggle } from "../shared/package-toggle.ts";

const toggle = createPackageToggle({
  command: "visual-explainer",
  packageName: "visual-explainer",
  label: "Visual explainer",
  // Match the canonical git source and its HTTPS spelling, including optional
  // .git and @refs (branch refs can contain slashes), but never sibling repos.
  matches: (source) => /^(?:git:github\.com\/|(?:git:)?https:\/\/github\.com\/)nicobailon\/visual-explainer(?:\.git)?(?:@[^\s]+)?$/.test(source),
  enableChoice: "On — load visual-explainer resources",
  offNote: "The package remains installed. Prior session history is unchanged; use /new for a clean context.",
});

export const { getState: getVisualExplainerState, setEnabled: setVisualExplainerEnabled } = toggle;
export default toggle.register;
