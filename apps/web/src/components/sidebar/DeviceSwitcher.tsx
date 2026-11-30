import { useNavigate } from '@tanstack/react-router';
import { PopoverClose, PopoverContent, PopoverRoot, PopoverTrigger, cn } from '@tuffcode/ui';
import { ChevronsUpDown, MonitorSmartphone } from 'lucide-react';
import { useAppStore } from '../../store/app-store';
import { resolveActiveDevice } from '../../store/device-registry';

/**
 * The footer device switcher. It only appears once a second device exists, so a
 * single machine renders the sidebar exactly as before. Selecting a device shows its
 * chats; the index route then resolves that device's newest thread.
 */
export function DeviceSwitcher() {
  const devices = useAppStore((state) => state.devices);
  const activeDeviceId = useAppStore((state) => state.activeDeviceId);
  const setActiveDevice = useAppStore((state) => state.setActiveDevice);
  const navigate = useNavigate();
  const active = resolveActiveDevice(devices, activeDeviceId);

  if (devices.length < 2 || active === undefined) return null;

  function select(deviceId: string): void {
    setActiveDevice(deviceId);
    void navigate({ to: '/' });
  }

  return (
    <PopoverRoot>
      <PopoverTrigger
        data-testid="sidebar-device-switcher"
        aria-label={`Device: ${active.label}`}
        title={`Device: ${active.label}`}
        className={cn(
          'flex h-11 w-full items-center gap-2 rounded-md px-2 text-left text-sm md:h-8',
          'text-sidebar-foreground transition-colors duration-150 hover:bg-sidebar-row-hover',
          'outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset',
        )}
      >
        <MonitorSmartphone
          aria-hidden="true"
          strokeWidth={1.75}
          className="size-4 shrink-0 text-sidebar-muted-foreground"
        />
        <span data-testid="sidebar-device-label" className="min-w-0 flex-1 truncate">
          {active.label}
        </span>
        <span
          role="img"
          aria-label={active.connected ? 'Connected' : 'Offline'}
          className={cn(
            'size-2 shrink-0 rounded-full',
            active.connected ? 'bg-success' : 'bg-muted-foreground',
          )}
        />
        <ChevronsUpDown
          aria-hidden="true"
          strokeWidth={1.75}
          className="size-3.5 shrink-0 text-sidebar-muted-foreground"
        />
      </PopoverTrigger>
      <PopoverContent side="top" align="start" className="w-64 p-1">
        <div className="flex flex-col" data-testid="sidebar-device-list">
          {devices.map((device) => {
            const current = device.id === active.id;
            return (
              <PopoverClose
                key={device.id}
                data-testid={`sidebar-device-${device.id}`}
                aria-current={current ? 'true' : undefined}
                onClick={() => select(device.id)}
                className={cn(
                  'flex h-9 w-full items-center gap-2 rounded-md px-2 text-left text-sm',
                  current ? 'bg-accent text-foreground' : 'text-foreground hover:bg-accent',
                )}
              >
                <MonitorSmartphone
                  aria-hidden="true"
                  strokeWidth={1.75}
                  className="size-4 shrink-0 text-muted-foreground"
                />
                <span className="min-w-0 flex-1 truncate">{device.label}</span>
                <span
                  className={cn(
                    'flex shrink-0 items-center gap-1 text-2xs',
                    device.connected ? 'text-success-foreground' : 'text-muted-foreground',
                  )}
                >
                  <span
                    aria-hidden="true"
                    className={cn(
                      'size-2 rounded-full',
                      device.connected ? 'bg-success' : 'bg-muted-foreground',
                    )}
                  />
                  {device.connected ? 'Connected' : 'Offline'}
                </span>
              </PopoverClose>
            );
          })}
        </div>
      </PopoverContent>
    </PopoverRoot>
  );
}
