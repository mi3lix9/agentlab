// One change: of `topic` and `id` on `upstream`, or (topic '') anything there, after a reset or a drop.
export interface Told {
  upstream: string;
  topic: string;
  id: string;
}

// What a service keeps of its answers while its feed says nothing changed.
export interface Kept {
  changed(live: boolean): void; // drop what is kept; live: the feed is open, so keeping is safe again
}
