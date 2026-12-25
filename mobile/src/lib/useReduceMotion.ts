import { useEffect, useState } from 'react';
import { AccessibilityInfo } from 'react-native';

let cachedReduceMotion = false;

void AccessibilityInfo.isReduceMotionEnabled()
  .then(value => {
    cachedReduceMotion = value;
  })
  .catch(() => {});

AccessibilityInfo.addEventListener?.('reduceMotionChanged', value => {
  cachedReduceMotion = value;
});

export function getReduceMotion(): boolean {
  return cachedReduceMotion;
}

export function useReduceMotion(): boolean {
  const [reduce, setReduce] = useState(cachedReduceMotion);

  useEffect(() => {
    let alive = true;
    void AccessibilityInfo.isReduceMotionEnabled()
      .then(value => {
        cachedReduceMotion = value;
        if (alive) setReduce(value);
      })
      .catch(() => {});
    const subscription = AccessibilityInfo.addEventListener?.(
      'reduceMotionChanged',
      value => {
        cachedReduceMotion = value;
        if (alive) setReduce(value);
      }
    );
    return () => {
      alive = false;
      subscription?.remove?.();
    };
  }, []);

  return reduce;
}
