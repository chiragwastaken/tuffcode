import { cn } from '@tuffcode/ui';
import { ChevronDown, ChevronRight, MonitorSmartphone } from 'lucide-react';
import type { DeviceEntry } from '../../store/device-registry';

export interface DeviceGroupHeaderProps {
  device: DeviceEntry;
  threadCount: number;
  active: boolean;
  onSelect: (deviceId: string) => void;
}

/**
 * One device's row above its projects. Only the selected device expands, so this row
 * doubles as the group toggle; the dot and label say whether the device is live.
 */
export function DeviceGroupHeader({
  device,
  threadCount,
  active,
  onSelect,
}: DeviceGroupHeaderProps) {
  const Chevron = active ? ChevronDown : ChevronRight;
  return (
    <div className="border-t border-sidebar-border pt-1">
      <button
        type="button"
        data-testid="device-toggle"
        data-device-id={device.id}
        aria-expanded={active}
        onClick={() => onSelect(device.id)}
        className={cn(
          'flex h-11 w-full items-center gap-1.5 rounded-sm px-1 text-left md:h-[26px]',
          'hover:bg-sidebar-row-hover',
          'outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset',
        )}
      >
        <Chevron
          aria-hidden="true"
          strokeWidth={1.75}
          className="size-3 shrink-0 text-sidebar-muted-foreground"
        />
        <MonitorSmartphone
          aria-hidden="true"
          strokeWidth={1.75}
          className="size-3.5 shrink-0 text-sidebar-muted-foreground"
        />
        <span
          data-testid="device-name"
          className="min-w-0 truncate text-xs font-medium text-sidebar-foreground"
        >
          {device.label}
        </span>
        <span
          role="img"
          aria-label={device.connected ? 'Connected' : 'Offline'}
          title={device.connected ? 'Connected' : 'Offline'}
          className={cn(
            'size-2 shrink-0 rounded-full',
            device.connected ? 'bg-success' : 'bg-muted-foreground',
          )}
        />
        <span className="ml-auto shrink-0 pr-1 text-2xs tabular-nums text-sidebar-muted-foreground">
          {threadCount}
        </span>
      </button>
    </div>
  );
}
