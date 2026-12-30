import { useEffect, useRef, useState } from "react";

/**
 * Says a panel (D134): plays `sound`, and stops when it changes. Returns how far it is, in
 * ms. A browser that wants a click before any sound stays silent until the next panel.
 */
export function useVoice(sound: string | null, next: string | null, onEnd: () => void) {
  const [heard, setHeard] = useState(0);
  const end = useRef(onEnd);
  end.current = onEnd;
  // One element for the whole book: phones only let one that a tap started go on.
  const audio = useRef<HTMLAudioElement>(null);

  useEffect(() => {
    setHeard(0);
    if (!sound) return;
    audio.current ??= new Audio();
    const player = audio.current;
    const onTime = () => setHeard(player.currentTime * 1000);
    const onEnded = () => end.current();
    player.addEventListener("timeupdate", onTime);
    player.addEventListener("ended", onEnded);
    // A sound that can't be played doesn't stop the reading.
    player.addEventListener("error", onEnded);
    player.src = sound;
    player.play().catch(() => {});
    return () => {
      player.removeEventListener("timeupdate", onTime);
      player.removeEventListener("ended", onEnded);
      player.removeEventListener("error", onEnded);
      player.pause();
    };
  }, [sound]);

  // The next one, ready ahead.
  const ahead = useRef<HTMLAudioElement>(null);
  useEffect(() => {
    if (!sound || !next) return;
    ahead.current ??= new Audio();
    ahead.current.preload = "auto";
    ahead.current.src = next;
  }, [sound, next]);
  return heard;
}
