import { createPackageToggle } from "../shared/package-toggle.ts";

const toggle = createPackageToggle({
  command: "web-access",
  packageName: "pi-web-access",
  label: "Web access",
  matches: (source) => /^npm:pi-web-access(?:@\S(?:.*\S)?)?$/.test(source),
  enableChoice: "On — load web tools and the librarian skill",
  offNote: "The package remains installed.",
});

export const { getState: getWebAccessState, setEnabled: setWebAccessEnabled } = toggle;
export default toggle.register;
