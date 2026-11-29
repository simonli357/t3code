import { useNavigation } from "@react-navigation/native";
import { SESSION_MOVE_REFRESH_MS, sessionMoveNotice } from "@t3tools/client-runtime/state/threads";
import type { EnvironmentId, SessionMoveResult, ThreadId } from "@t3tools/contracts";
import { useEffect, useMemo, useState } from "react";
import { Pressable, View } from "react-native";

import { AppText as Text } from "../../components/AppText";
import { useEnvironments } from "../../state/environments";
import { useAtomCommand } from "../../state/use-atom-command";
import { readMove } from "./useNativeSessionMove";

/** The open thread's copy of a move that holds it; rechecked only while the move is in flight. */
export function useSessionMoveNotice(environmentId: EnvironmentId, threadId: ThreadId) {
  const { presentationById } = useEnvironments();
  const status = useAtomCommand(readMove, { reportFailure: false });
  const key = `${environmentId}:${threadId}`;
  const environment = presentationById.get(environmentId);
  // Asked before the environment connects, the status call fails as if nothing had moved.
  const supported =
    environment?.connection.phase === "connected" &&
    environment.serverConfig?.environment.capabilities.nativeSessionMoves === true;
  const [saved, setSaved] = useState<{ key: string; move: SessionMoveResult | null } | null>(null);
  useEffect(() => {
    if (!supported) return;
    let disposed = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const refresh = async () => {
      const result = await status({ environmentId, input: { threadId } });
      if (disposed) return;
      const move = result._tag === "Success" && result.value.locked ? result.value : null;
      setSaved({ key, move });
      if (move && move.state !== "complete")
        timer = setTimeout(() => void refresh(), SESSION_MOVE_REFRESH_MS);
    };
    void refresh();
    return () => {
      disposed = true;
      clearTimeout(timer);
    };
  }, [environmentId, key, status, supported, threadId]);
  const move = saved?.key === key ? saved.move : null;
  const target = move ? presentationById.get(move.targetEnvironmentId) : undefined;
  const notice = useMemo(
    () => sessionMoveNotice(move, target?.entry.target.label ?? "another computer"),
    [move, target],
  );
  return { move, notice, targetKnown: target !== undefined };
}

export function SessionMoveNoticeCard({
  move,
  notice,
  targetKnown,
}: ReturnType<typeof useSessionMoveNotice>) {
  const navigation = useNavigation();
  if (!move || !notice) return null;
  return (
    <View className="px-4 pb-3">
      <View className="gap-2 rounded-[20px] border-continuous bg-card p-4">
        <Text accessibilityLiveRegion="polite" className="text-sm text-foreground">
          {notice.title}
        </Text>
        <Text selectable className="text-xs text-foreground-muted">
          {notice.description}
        </Text>
        {notice.kind === "moved" && targetKnown ? (
          <Pressable
            accessibilityRole="button"
            onPress={() =>
              navigation.navigate("Thread", {
                environmentId: String(move.targetEnvironmentId),
                threadId: String(move.targetThreadId),
              })
            }
            className="self-start py-1 active:opacity-60"
          >
            <Text className="text-sm text-foreground">Open there</Text>
          </Pressable>
        ) : null}
      </View>
    </View>
  );
}
