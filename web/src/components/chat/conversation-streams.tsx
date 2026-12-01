/**
 * 会话流采集器：通过单条 WebSocket 为正在显示（当前 + 分屏）以及切走后仍在运行的会话
 * 复用订阅 `conv:<id>`。
 */
import { useEffect } from "react";
import { useWsChannel } from "@/api/ws";
import type { ConversationView } from "@/api/types";
import { convStore } from "@/state/conv-store";

function ConversationStream({ conversationId }: { conversationId: number }) {
  const { data, status, lastEventAt, serverError } = useWsChannel<ConversationView>(`conv:${conversationId}`);

  useEffect(() => {
    convStore.set(conversationId, { data, status, lastEventAt, serverError });
  }, [conversationId, data, status, lastEventAt, serverError]);

  useEffect(() => () => convStore.delete(conversationId), [conversationId]);

  return null;
}

export function ConversationStreams({ ids }: { ids: number[] }) {
  return (
    <>
      {ids.map((id) => (
        <ConversationStream key={id} conversationId={id} />
      ))}
    </>
  );
}
