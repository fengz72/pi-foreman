/**
 * 全局时钟。
 *
 * 相对时间（"12 秒前"）和任务倒计时都需要一个会走动的 now。
 * 每个组件自己 setInterval 的话，一个面板能有十几个定时器；
 * 这里用一个共享的 1s ticker，所有消费者读同一个值。
 */
import { createContext, useContext, useEffect, useState, type ReactNode } from "react";

const NowContext = createContext<number>(Date.now());

export function NowProvider({ children }: { children: ReactNode }) {
  const [now, setNow] = useState(() => Date.now());

  useEffect(() => {
    const id = setInterval(() => setNow(Date.now()), 1000);
    // 标签页切回来时立刻校正一次，避免后台节流导致的长时间偏差
    const onFocus = () => setNow(Date.now());
    window.addEventListener("focus", onFocus);
    return () => {
      clearInterval(id);
      window.removeEventListener("focus", onFocus);
    };
  }, []);

  return <NowContext.Provider value={now}>{children}</NowContext.Provider>;
}

/** 当前时间戳，每秒更新一次 */
export function useNow(): number {
  return useContext(NowContext);
}
