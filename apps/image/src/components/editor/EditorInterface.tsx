import { useState, lazy, Suspense } from 'react';
import { Toolbar } from './toolbar/Toolbar';
import { LeftPanel } from './panels/LeftPanel';
import { Canvas } from './canvas/Canvas';
import { Inspector } from './inspector/Inspector';
import { LayerPanel } from './layers/LayerPanel';
import { HistoryPanel } from './panels/HistoryPanel';
import { GuidePanel } from './panels/GuidePanel';
import { PagesBar } from './pages/PagesBar';
import { useUIStore } from '../../stores/ui-store';
import { useProjectStore } from '../../stores/project-store';
import { Layers, History, Ruler } from 'lucide-react';

const ExportDialog = lazy(() => import('./ExportDialog').then(m => ({ default: m.ExportDialog })));

type BottomTab = 'layers' | 'history' | 'guides';

export function EditorInterface() {
  const { isPanelCollapsed, isInspectorCollapsed, isExportDialogOpen, closeExportDialog } = useUIStore();
  const { project } = useProjectStore();
  const [bottomTab, setBottomTab] = useState<BottomTab>('layers');

  if (!project) {
    return (
      <div className="h-full w-full flex items-center justify-center bg-background">
        <p className="text-muted-foreground">No project loaded</p>
      </div>
    );
  }

  return (
    <div className="lg-ambient h-full w-full flex flex-col bg-background overflow-hidden">
      <Toolbar />

      <div className="flex-1 flex overflow-hidden">
        {!isPanelCollapsed && (
          <div className="lg-glass-thin w-72 border-r border-border flex flex-col">
            <LeftPanel />
          </div>
        )}

        <div className="flex-1 flex flex-col overflow-hidden">
          <div className="flex-1 flex overflow-hidden">
            <Canvas />
          </div>
          <PagesBar />
        </div>

        {!isInspectorCollapsed && (
          <div className="lg-glass-thin w-72 border-l border-border flex flex-col">
            <div className="flex-1 overflow-y-auto">
              <Inspector />
            </div>
            <div className="h-64 border-t border-border flex flex-col">
              <div className="lg-segmented m-2">
                <button
                  onClick={() => setBottomTab('layers')}
                  data-state={bottomTab === 'layers' ? 'on' : 'off'}
                  className="flex items-center justify-center gap-1.5"
                >
                  <Layers size={14} />
                  Layers
                </button>
                <button
                  onClick={() => setBottomTab('guides')}
                  data-state={bottomTab === 'guides' ? 'on' : 'off'}
                  className="flex items-center justify-center gap-1.5"
                >
                  <Ruler size={14} />
                  Guides
                </button>
                <button
                  onClick={() => setBottomTab('history')}
                  data-state={bottomTab === 'history' ? 'on' : 'off'}
                  className="flex items-center justify-center gap-1.5"
                >
                  <History size={14} />
                  History
                </button>
              </div>
              <div className="flex-1 overflow-hidden">
                {bottomTab === 'layers' && <LayerPanel />}
                {bottomTab === 'guides' && <GuidePanel />}
                {bottomTab === 'history' && <HistoryPanel />}
              </div>
            </div>
          </div>
        )}
      </div>

      {isExportDialogOpen && (
        <Suspense fallback={null}>
          <ExportDialog open={isExportDialogOpen} onClose={closeExportDialog} />
        </Suspense>
      )}
    </div>
  );
}
