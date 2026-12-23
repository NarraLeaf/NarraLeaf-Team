/** Going to a place in the story: the address says which, and the page is told when it is on screen already. */
import { withPlace, type StoryPlace } from "./routes";

/** Said when the address of the story page came to name another place. */
export const PLACE_EVENT = "nlteam:place";

/** Put a place in the address of the story page just opened, and have the page go there. */
export function showPlace(place: StoryPlace): void {
  window.history.replaceState(null, "", `${window.location.pathname}${withPlace(window.location.search, place)}`);
  window.dispatchEvent(new Event(PLACE_EVENT));
}
