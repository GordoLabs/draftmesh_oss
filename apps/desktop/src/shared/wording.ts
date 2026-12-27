import type { AppInfo } from "./contract";

/** On a Deployer server, "this computer" would be read as the one the browser runs on. The narrower phrases come first. */
const SERVER: [RegExp, string][] = [
  [/You can keep using your computer, but keep this app open until it is done\./g, "You can close this page meanwhile."],
  [/ Keep (this|the) app open( until (then|it is done))?\./g, " You can close this page meanwhile."],
  [/quit the app and open it again/g, "reload the page"],
  [/The app is closing\./g, "The Deployer is restarting."],
  [/Open it again to continue\./g, "Try again in a few minutes."],
  [/so the app asks for them each time you open it/g, "so you are asked for them again after each restart"],
  [/allow this computer again/g, "allow the Deployer again"],
  [/Allow this computer/g, "Allow the Deployer"],
  [/Your internet address has changed/g, "The Deployer's internet address has changed"],
  [/You will be asked for them the next time you open the app/g, "You will be asked for them again after the Deployer restarts"],
  [/restart the app/g, "restart the Deployer's server"],
  [/on this computer/g, "on the Deployer's server"],
  [/\bthis computer/g, "the Deployer's server"],
  [/\bThis computer/g, "The Deployer's server"],
];

/** Says a message as the edition that shows it means it. */
export function wordingFor(edition: AppInfo["edition"]): (text: string) => string {
  return edition === "app" ? (text) => text : (text) => SERVER.reduce((out, [phrase, instead]) => out.replace(phrase, instead), text);
}
