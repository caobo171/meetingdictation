'use client';

import { ComputerDesktopIcon } from '@heroicons/react/24/outline';
import Link from 'next/link';
import { useEffect, useState } from 'react';

import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert';
import { Button } from '@/components/ui/button';
import { deviceMedia, type DeviceMedia } from '@/lib/deviceVault';

import { Dictation, type DictationProps } from './Dictation';

type Props = Omit<DictationProps, 'recording'> & {
  recording: Omit<DictationProps['recording'], 'sourceType' | 'mediaUrl'> & { deviceKey: string; sourceUrl: string | null };
};

/**
 * A recording saved with the extension's "Save offline": the transcript is on
 * the account, the video on the computer that saved it. Play it from there.
 */
export function DeviceDictation({ recording, ...rest }: Props) {
  const [media, setMedia] = useState<(DeviceMedia & { url?: string }) | null>(null);

  useEffect(() => {
    let url: string | undefined;
    let cancelled = false;
    void deviceMedia(recording.deviceKey).then((m) => {
      if (cancelled) return;
      if ('blob' in m) url = URL.createObjectURL(m.blob);
      setMedia({ ...m, url });
    });
    return () => {
      cancelled = true;
      if (url) URL.revokeObjectURL(url);
    };
  }, [recording.deviceKey]);

  if (!media) return <p className="text-sm text-muted-foreground">Opening the recording saved on this computer…</p>;

  if ('blob' in media && media.url) {
    return (
      <Dictation
        {...rest}
        recording={{ ...recording, sourceType: 'upload', mediaUrl: media.url, mediaType: media.blob.type || recording.mediaType }}
      />
    );
  }

  const missing = 'missing' in media ? media.missing : 'error';
  return (
    <div className="mx-auto max-w-2xl space-y-4">
      <h1 className="truncate text-2xl font-semibold tracking-tight">{recording.title}</h1>
      <Alert variant="warning">
        <ComputerDesktopIcon />
        <AlertTitle>
          {missing === 'no-extension'
            ? 'Open this on the computer where you saved it'
            : missing === 'not-on-device'
              ? 'This recording is saved on another computer'
              : 'The saved recording could not be opened'}
        </AlertTitle>
        <AlertDescription>
          {missing === 'no-extension' ? (
            <p>
              The video is kept on your computer by the MeetingDictation extension, not on our servers. Use Chrome with the extension installed, on the
              computer where you pressed <b>Save offline</b>.
            </p>
          ) : missing === 'not-on-device' ? (
            <p>
              The video is kept by the extension on the computer where you pressed <b>Save offline</b>. Open the meeting recording on this computer and
              press <b>Save offline</b> in the extension again to keep a copy here too.
            </p>
          ) : (
            <p>{('error' in media && media.error) || 'Try reloading the page.'}</p>
          )}
        </AlertDescription>
      </Alert>
      <div className="flex gap-2">
        {recording.sourceUrl && (
          <Button asChild>
            <a href={recording.sourceUrl} target="_blank" rel="noreferrer">
              Open the meeting recording
            </a>
          </Button>
        )}
        {missing === 'no-extension' && (
          <Button asChild variant="outline">
            <Link href="/app/extension">Get the extension</Link>
          </Button>
        )}
      </div>
    </div>
  );
}
