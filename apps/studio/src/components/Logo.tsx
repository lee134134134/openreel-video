/** AI FDE HUB brand mark (shared with the main app). Renders the project logo. */
export function Logo({ className = "", size }: { className?: string; size?: number }) {
  return (
    <img
      src="/logo.png"
      alt="Ai FDE HUB"
      className={`object-contain ${className}`}
      width={size}
      height={size}
      draggable={false}
    />
  );
}
