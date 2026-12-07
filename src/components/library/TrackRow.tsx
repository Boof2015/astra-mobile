import { useState } from 'react';
import {
  View,
  StyleSheet,
  type GestureResponderEvent
} from 'react-native';
import { Image } from 'expo-image';
import { Ionicons } from '@expo/vector-icons';
import { Text } from '@/components/Text';
import { AstraLogo } from '@/components/AstraLogo';
import { AtmosBadge, FormatBadges } from '@/components/FormatBadge';
import { hasAtmosMetadata } from '@/audio/atmos';
import { RemoteSourceBadge } from '@/components/RemoteSourceBadge';
import { SwipeableRow } from '@/components/SwipeableRow';
import {
  radius,
  spacing,
} from '@/theme';
import { createThemedStyles, useColors } from '@/theme/themed';
import { AppPressable, SCROLL_PRESS_DELAY } from '@/components/AppPressable';
import { formatDuration } from '@/lib/format';
import { playHaptic } from '@/lib/haptics';
import { trackArtworkThumbSource } from '@/library/artwork';
import { dbTrackToTrack } from '@/library/trackAdapter';
import { enqueueEnd, enqueueTop } from '@/audio/playbackController';
import type { DbTrack, RecentTrackSummary } from '@/types/library';

const ART_SIZE = 44;
const ROW_MIN_HEIGHT = ART_SIZE + (spacing.sm + 2) * 2;
const ACTIONS_BUTTON = 34;

type DisplayTrack = RecentTrackSummary & Partial<Pick<DbTrack,
  'duration' | 'format' | 'sample_rate' | 'bit_depth' | 'track_number'
>>;

type TrackRowProps = (
  | { track: DbTrack; swipeToQueue?: boolean }
  | { track: DisplayTrack; swipeToQueue: false }
) & {
  onPress: () => void;
  /** Opens the track actions sheet where wired. */
  onLongPress?: () => void;
  /** Visible trailing affordance for the track actions sheet. */
  onOpenActions?: () => void;
  /** Secondary line falls back to the track artist. */
  showArtist?: boolean;
  /** Leading track number, for album-ordered lists. */
  showTrackNumber?: boolean;
  /** Codec/sample-rate line. Off in album-context lists where the artist matters more. */
  showFormat?: boolean;
  /** Overrides the secondary line; useful for artist pages that need album context. */
  subtitle?: string;
  /** Replaces duration for lists that show when a song was played. */
  trailingText?: string;
  trailingDetail?: string;
  active?: boolean;
  /** Multi-select: press toggles selection, checkbox leads, swipes/actions off. */
  selectionMode?: boolean;
  selected?: boolean;
  onToggleSelect?: () => void;
};

export function TrackRow(props: TrackRowProps) {
  const {
    track, onPress, onLongPress, onOpenActions, showArtist = true, showTrackNumber = false,
    showFormat = true, subtitle, trailingText, trailingDetail, active = false,
    selectionMode = false, selected = false, onToggleSelect,
  } = props;
  const styles = useStyles();
  const colors = useColors();
  // Key the artwork by hash (local) or identity path (remote) so the error fallback
  // and FlashList recycling work for both.
  const artKey = track.source_type !== 'local' ? track.path : track.artwork_hash;
  const [failedArtKey, setFailedArtKey] = useState<string | null>(null);

  const thumbUri = failedArtKey !== artKey ? trackArtworkThumbSource(track) : null;
  const secondaryText = [subtitle ?? (showArtist ? track.artist : null),
    track.availability_reason === 'source_offline' ? 'Server offline' : null].filter(Boolean).join(' · ');
  // Both children can render nothing; an empty row would still cost `meta`'s gap
  // plus the badges' own margin as dead space under the secondary line.
  const isRemote = !!track.source_type && track.source_type !== 'local';
  const hasFormat = !!(track.format || track.bit_depth || track.sample_rate);
  const codecMetadata = {
    codec: track.codec ?? undefined,
    codecProfile: track.codec_profile ?? undefined,
    isAtmosJoc: track.is_atmos_joc === 1,
  };
  const showBadges = isRemote || hasAtmosMetadata(codecMetadata) || (showFormat && hasFormat);
  const longPressAction = selectionMode ? onToggleSelect : (onLongPress ?? onOpenActions);
  const handleLongPress = longPressAction
    ? () => {
        playHaptic('holdAccepted');
        longPressAction();
      }
    : undefined;
  const openActions = (event: GestureResponderEvent) => {
    event.stopPropagation();
    onOpenActions?.();
  };

  const trailing = (
    <Text variant="mono" style={[styles.duration, selectionMode && styles.durationSelection]}>
      {trailingText ?? formatDuration(track.duration ?? 0)}
    </Text>
  );
  const row = (
    <AppPressable
       unstable_pressDelay={SCROLL_PRESS_DELAY}
      style={[styles.row, selectionMode && selected && styles.rowSelected]}
      onPress={selectionMode ? onToggleSelect : onPress}
      onLongPress={handleLongPress}
      accessibilityRole="button"
      accessibilityState={selectionMode ? { selected } : undefined}
    >
      {selectionMode ? (
        <Ionicons
          name={selected ? 'checkmark-circle' : 'ellipse-outline'}
          size={22}
          color={selected ? colors.accent : colors.textTertiary}
          style={styles.checkbox}
        />
      ) : null}
      <View style={styles.art}>
        {thumbUri ? (
          <Image
            source={{ uri: thumbUri }}
            style={styles.artImage}
            contentFit="cover"
            cachePolicy="memory-disk"
            recyclingKey={artKey ?? undefined}
            transition={null}
            allowDownscaling
            onError={() => setFailedArtKey(artKey)}
          />
        ) : (
          <AstraLogo size={18} />
        )}
      </View>

      {showTrackNumber ? (
        <Text variant="mono" style={styles.trackNumber}>
          {track.track_number ?? ''}
        </Text>
      ) : null}

      <View style={styles.meta}>
        <Text
          variant="body"
          numberOfLines={1}
          style={[styles.title, active && styles.titleActive]}
        >
          {track.title}
        </Text>
        {secondaryText ? (
          <Text variant="label" numberOfLines={1}>
            {secondaryText}
          </Text>
        ) : null}
        {showBadges ? (
          <View style={styles.badges}>
            <AtmosBadge track={codecMetadata} />
            <RemoteSourceBadge sourceType={track.source_type} />
            {showFormat ? (
              <FormatBadges
                variant="plain"
                track={{
                  format: track.format ?? '',
                  bitDepth: track.bit_depth ?? undefined,
                  sampleRate: track.sample_rate ?? undefined,
                }}
              />
            ) : null}
          </View>
        ) : null}
      </View>

      {trailingDetail ? (
        <View style={styles.trailing}>
          {trailing}
          <Text variant="caption">{trailingDetail}</Text>
        </View>
      ) : trailing}

      {onOpenActions && !selectionMode ? (
        <AppPressable
          feedback="control" unstable_pressDelay={SCROLL_PRESS_DELAY}
          style={styles.actionsButton}
          onPress={openActions}
          hitSlop={8}
          accessibilityRole="button"
          accessibilityLabel={`More actions for ${track.title}`}
        >
          <Ionicons name="ellipsis-horizontal" size={18} color={colors.textTertiary} />
        </AppPressable>
      ) : null}
    </AppPressable>
  );

  if (props.swipeToQueue === false || selectionMode) return row;

  return (
    <SwipeableRow
      swipeRight={{
        icon: 'play',
        color: colors.accent,
        onCommit: () => void enqueueTop(dbTrackToTrack(props.track)),
      }}
      swipeLeft={{
        icon: 'list',
        color: colors.bgTertiary,
        iconColor: colors.accentText,
        onCommit: () => void enqueueEnd(dbTrackToTrack(props.track)),
      }}
    >
      {row}
    </SwipeableRow>
  );
}

const useStyles = createThemedStyles((colors) => ({
  row: {
    flexDirection: 'row',
    alignItems: 'center',
    minHeight: ROW_MIN_HEIGHT,
    paddingVertical: spacing.sm + 2,
    gap: spacing.md,
    // Opaque so the swipe action lane only shows where the row has slid away.
    backgroundColor: colors.bgPrimary,
    borderBottomColor: colors.glassBorder,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  rowSelected: {
    backgroundColor: colors.glassHighlight,
  },
  checkbox: {
    flexShrink: 0,
  },
  art: {
    width: ART_SIZE,
    height: ART_SIZE,
    flexShrink: 0,
    borderRadius: radius.sm,
    backgroundColor: colors.bgTertiary,
    borderColor: colors.glassBorder,
    borderWidth: StyleSheet.hairlineWidth,
    alignItems: 'center',
    justifyContent: 'center',
    overflow: 'hidden',
  },
  artImage: {
    width: '100%',
    height: '100%',
  },
  trackNumber: {
    width: 20,
    flexShrink: 0,
    // The row's uniform gap plus a right-aligned box leaves the number floating
    // too far off the artwork; pull it back in toward the cover.
    marginLeft: -spacing.sm,
    fontSize: 12,
    color: colors.textTertiary,
    textAlign: 'right',
  },
  meta: {
    flex: 1,
    minWidth: 0,
    gap: 2,
  },
  title: {
    fontSize: 15,
  },
  titleActive: {
    color: colors.accent,
  },
  badges: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.xs,
    marginTop: 2,
  },
  trailing: {
    alignItems: 'flex-end',
  },
  duration: {
    minWidth: 42,
    flexShrink: 0,
    fontSize: 12,
    color: colors.textTertiary,
    textAlign: 'right',
  },
  // Selection mode drops the actions button; reserve its footprint so the
  // duration holds its position instead of sliding to the row edge.
  durationSelection: {
    marginRight: ACTIONS_BUTTON + spacing.md,
  },
  actionsButton: {
    width: ACTIONS_BUTTON,
    height: 34,
    flexShrink: 0,
    borderRadius: radius.pill,
    alignItems: 'center',
    justifyContent: 'center',
  },
}));
