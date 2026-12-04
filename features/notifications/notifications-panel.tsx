'use client';

import { useId, useOptimistic, useState } from 'react';
import { BellIcon, BellOffIcon, SparklesIcon } from 'lucide-react';
import { CheckField } from '@/components/field';
import { PanelHeading } from '@/components/help';
import { ActionError, useAction } from '@/components/use-action';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardHeader } from '@/components/ui/card';
import { Switch } from '@/components/ui/switch';
import { BUTTONS, PANEL, SMALL, SUBHEAD } from '@/features/scraping/panel-styles';
import { ScrapeButton } from '@/features/scraping/scrape-button';
import { Input } from '@/components/ui/input';
import {
  sendQueueAction,
  setAiFilterAction,
  setMutedAction,
  setNotifyAction,
  setNotifyMinFitAction,
  setNotifyMinSalaryAction,
} from './actions';
import { NotificationsHelp } from './notifications-help';
import { PushDevice } from './push-device';

// Settings → Notifications: where new offers go and what holds them, for every channel (Telegram and
// push), and push on this device. The toggles behave like the other panels': the new value shows at
// once (useOptimistic), "Saved." is a toast, what went wrong shows next to the control (useAction).

/** "Telegram and push (2 devices)", or null when nothing can send */
function channelsLine(telegram: boolean, devices: number) {
  const push = devices ? `push (${devices} device${devices === 1 ? '' : 's'})` : null;
  const names = [telegram ? 'Telegram' : null, push].filter(Boolean);
  return names.length ? names.join(' and ') : null;
}

export function NotificationsPanel({
  notify,
  muted,
  queued,
  ai,
  telegram,
  push,
}: {
  notify: boolean;
  muted: boolean;
  queued: number;
  /**
   * the AI filter: on in settings, the matches' minimum fit and monthly salary (PLN) to be sent, the
   * active profile (if usable), whether OPENAI_API_KEY is set
   */
  ai: { on: boolean; minFit: number; minSalary: number; profile: string | null; keySet: boolean };
  /** TELEGRAM_BOT_TOKEN and TELEGRAM_CHAT_ID are set, and "Send to Telegram" is on */
  telegram: boolean;
  /** the VAPID public key (null: push isn't set up), and the subscribed devices' endpoints */
  push: { publicKey: string | null; endpoints: string[] };
}) {
  const act = useAction();
  // what the buttons show right away; the refreshed page brings the real values
  type View = { notify: boolean; muted: boolean; queued: number; aiOn: boolean };
  const [view, show] = useOptimistic<View, Partial<View>>({ notify, muted, queued, aiOn: ai.on }, (cur, patch) => ({
    ...cur,
    ...patch,
  }));
  const channels = channelsLine(telegram, push.endpoints.length);
  return (
    <Card className={PANEL} role="region" aria-labelledby="notifications-h">
      <CardHeader className="px-4">
        <PanelHeading id="notifications-h" title="Notifications" help={<NotificationsHelp />} />
      </CardHeader>
      <CardContent className="px-4">
        <p className={SMALL}>
          {channels ? (
            <>New offers go to {channels}.</>
          ) : (
            <span className="text-warning">
              Nothing sends new offers yet: enable this device below, or set up Telegram and switch it on.
            </span>
          )}{' '}
          <a href="#health-h" className="text-brand underline-offset-4 hover:underline">
            Health
          </a>{' '}
          says whether each one works.
        </p>

        <h3 className={SUBHEAD}>This device</h3>
        <PushDevice publicKey={push.publicKey} endpoints={push.endpoints} />

        <h3 className={SUBHEAD}>New offers</h3>
        <div className="flex flex-wrap items-center gap-x-3.5 gap-y-2 text-sm">
          <CheckField>
            <Switch
              checked={view.notify}
              onCheckedChange={(on) => {
                act.run(
                  () => setNotifyAction({ on }),
                  () => show({ notify: on }),
                );
              }}
            />
            Send new offers
          </CheckField>
          <span className="text-xs">
            {view.muted ? (
              <>
                <BellOffIcon /> Muted, {view.queued} waiting
              </>
            ) : (
              <>
                <BellIcon /> On{view.queued ? `, ${view.queued} waiting` : ''}
              </>
            )}
          </span>
        </div>
        <div className={BUTTONS}>
          <Button
            type="button"
            variant="outline"
            aria-busy={act.busy || undefined}
            onClick={() => {
              const mute = !view.muted;
              act.run(
                () => setMutedAction({ muted: mute }),
                () => show(mute ? { muted: true } : { muted: false, queued: 0 }),
              );
            }}
          >
            {view.muted ? 'Unmute and send' : 'Mute'}
          </Button>
          {view.queued > 0 && (
            <Button
              type="button"
              variant="outline"
              aria-busy={act.busy || undefined}
              onClick={() => act.run(sendQueueAction, () => show({ queued: 0 }))}
            >
              Send the {view.queued} now
            </Button>
          )}
          <ScrapeButton />
        </div>
        <CheckField className="mt-2.5">
          <Switch
            checked={view.aiOn}
            onCheckedChange={(on) => {
              act.run(
                () => setAiFilterAction({ on }),
                () => show({ aiOn: on }),
              );
            }}
          />
          <span>
            <SparklesIcon /> Only offers the AI profile matches{ai.profile ? ` (“${ai.profile}”)` : ''}
          </span>
        </CheckField>
        <p className="mt-0.5 mb-0 ml-10 text-xs text-muted-foreground">
          {!view.aiOn
            ? 'Off: every new offer is sent.'
            : !ai.keySet
              ? 'OPENAI_API_KEY isn’t set: until it is, every new offer is sent.'
              : !ai.profile
                ? 'No AI profile yet (AI filter → Profile): until then, every new offer is sent.'
                : 'On: only the matches are sent, with their fit.'}
        </p>
        {view.aiOn && <NotifyMinFit key={ai.minFit} minFit={ai.minFit} run={act.run} />}
        {view.aiOn && <NotifyMinSalary key={ai.minSalary} minSalary={ai.minSalary} run={act.run} />}
        <ActionError error={act.error} />
      </CardContent>
    </Card>
  );
}

/**
 * The matches' minimum fit to be sent: the ones under it are only counted. Saved with its button (or
 * Enter); empty or 0 sends every match. The panel gives it a new key when the saved value changes.
 */
function NotifyMinFit({ minFit, run }: { minFit: number; run: ReturnType<typeof useAction>['run'] }) {
  const id = useId();
  const [text, setText] = useState(minFit ? String(minFit) : '');
  const changed = Number(text || 0) !== minFit;
  return (
    <form
      className="mt-2 ml-10 flex flex-wrap items-center gap-2 text-sm"
      noValidate // the action's schema says what's wrong ("A fit is 0–100%.")
      onSubmit={(event) => {
        event.preventDefault();
        if (changed) run(() => setNotifyMinFitAction({ minFit: Number(text || 0) }));
      }}
    >
      <label htmlFor={id}>Send only matches at</label>
      <Input
        id={id}
        type="number"
        inputMode="numeric"
        min={0}
        max={100}
        step={5}
        placeholder="0"
        value={text}
        onChange={(event) => setText(event.target.value)}
        className="h-8 w-20"
      />
      <span>% fit or more</span>
      {changed && (
        <Button type="submit" variant="outline" size="sm">
          Save
        </Button>
      )}
      <span className="basis-full text-xs text-muted-foreground">
        The ones under it are only counted in Telegram’s message, and a push comes only when one is at it. Empty or 0:
        every match is sent.
      </span>
    </form>
  );
}

/**
 * The matches' minimum monthly salary (PLN) to be sent: the pay the offer states, else the AI's estimate;
 * the ones under it are only counted. Saved like the minimum fit; empty or 0: pay doesn't matter.
 */
function NotifyMinSalary({ minSalary, run }: { minSalary: number; run: ReturnType<typeof useAction>['run'] }) {
  const id = useId();
  const [text, setText] = useState(minSalary ? String(minSalary) : '');
  const changed = Number(text || 0) !== minSalary;
  return (
    <form
      className="mt-2 ml-10 flex flex-wrap items-center gap-2 text-sm"
      noValidate // the action's schema says what's wrong
      onSubmit={(event) => {
        event.preventDefault();
        if (changed) run(() => setNotifyMinSalaryAction({ minSalary: Number(text || 0) }));
      }}
    >
      <label htmlFor={id}>Send only matches paying</label>
      <Input
        id={id}
        type="number"
        inputMode="numeric"
        min={0}
        step={1000}
        placeholder="0"
        value={text}
        onChange={(event) => setText(event.target.value)}
        className="h-8 w-28"
      />
      <span>PLN a month or more</span>
      {changed && (
        <Button type="submit" variant="outline" size="sm">
          Save
        </Button>
      )}
      <span className="basis-full text-xs text-muted-foreground">
        The top of the offer’s range, as it states it; when it states none, the AI’s estimate (marked “estimated” in
        Telegram). The amounts as given, B2B or not. Offers judged before this was asked aren’t held back. Empty or 0:
        pay doesn’t matter.
      </span>
    </form>
  );
}
