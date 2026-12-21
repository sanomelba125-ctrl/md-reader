import { useToastStore } from '@/components/toast';

/** Toast 容器：固定在底部居中 */
export function Toasts() {
  const items = useToastStore((s) => s.items);
  const remove = useToastStore((s) => s.remove);

  return (
    <div className="toasts" role="status" aria-live="polite">
      {items.map((t) => (
        <div key={t.id} className={`toast ${t.kind}`}>
          <span>{t.message}</span>
          {t.action && (
            <button
              className="mini-btn"
              onClick={() => {
                try {
                  t.action?.run();
                } finally {
                  remove(t.id);
                }
              }}
            >
              {t.action.label}
            </button>
          )}
        </div>
      ))}
    </div>
  );
}

/** 顶部细进度条 */
export function Progressbar({ active }: { active: boolean }) {
  return (
    <div
      className={`progressbar${active ? ' on' : ''}`}
      style={active ? { width: '60%' } : { width: '100%' }}
      aria-hidden="true"
    />
  );
}
