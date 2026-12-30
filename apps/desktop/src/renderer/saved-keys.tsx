// Using sign-in details again that the app holds for another deployment.
import { useEffect, useState } from "react";
import type { DeployerApi, DnsProviderId, SavedKeys } from "../shared/contract";
import { Checkbox, RadioCards } from "./ui";

const DIFFERENT = "";
const NONE: SavedKeys = { offers: [], sharedWith: [] };

const listed = (names: string[]): string => (names.length > 1 ? `${names.slice(0, -1).join(", ")} and ${names.at(-1)}` : names[0] ?? "");

/** `connected`: this deployment has details already, so another key is used only if the user picks it. `provider`: null for the cloud account. */
export function useSavedKeys(api: DeployerApi, id: string, provider: DnsProviderId | null, connected: boolean) {
  const [round, setRound] = useState(0);
  const [found, setFound] = useState<{ provider: DnsProviderId | null; keys: SavedKeys } | null>(null);
  const [picked, setPicked] = useState<{ provider: DnsProviderId | null; from: string } | null>(null);
  const [everywhere, setEverywhere] = useState(true);

  useEffect(() => {
    let live = true;
    const put = (keys: SavedKeys) => { if (live) setFound({ provider, keys }); };
    // Without them, the user enters a key as before.
    (provider ? api.savedKeys(id, provider) : api.savedKeys(id)).then(put, () => put(NONE));
    return () => { live = false; };
  }, [api, id, provider, round]);

  const current = found?.provider === provider ? found.keys : null;
  const { offers, sharedWith } = current ?? NONE;
  const choice = picked?.provider === provider ? picked.from : connected ? DIFFERENT : offers[0]?.from ?? DIFFERENT;
  return {
    loading: current === null, offers, sharedWith, everywhere, setEverywhere, choice,
    /** The deployment whose key to use. null: the user enters one. */
    from: offers.some((o) => o.from === choice) ? choice : null,
    pick: (from: string) => setPicked({ provider, from }),
    /** After a change of what is saved. */
    reload: () => { setPicked(null); setRound((n) => n + 1); },
  };
}
export type Saved = ReturnType<typeof useSavedKeys>;

/** Nothing, when there is nothing to use again. `account`: such as "DigitalOcean account". */
export function SavedKeyChoice({ saved, account, disabled }: { saved: Saved; account: string; disabled: boolean }) {
  const { offers } = saved;
  if (offers.length === 0) return null;
  return (
    <RadioCards
      legend={`Your ${account}`} value={saved.choice} onChange={saved.pick} disabled={disabled}
      choices={[
        ...offers.map(({ from, account: name, usedBy }) => ({
          value: from, title: offers.length > 1 ? `Use the key of ${listed(usedBy)}` : `Use your saved ${account}`,
          text: [name, offers.length > 1 ? null : `Used by ${listed(usedBy)}`].filter(Boolean).join(". "),
        })),
        { value: DIFFERENT, title: "Use a different key", text: "For another account, or to give this server a key of its own." },
      ]}
    />
  );
}

/** Nothing, unless another deployment has the key that is about to be replaced. */
export function ReplaceEverywhere({ saved }: { saved: Saved }) {
  if (saved.sharedWith.length === 0) return null;
  return (
    <Checkbox
      label={`Also replace the key of ${listed(saved.sharedWith)}`} checked={saved.everywhere} onChange={saved.setEverywhere}
      hint="The same key is saved there. A server that the new key can't manage keeps the old one."
    />
  );
}
