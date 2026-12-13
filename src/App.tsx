/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import React, { useState, useEffect, useRef, useCallback } from 'react';
import {
  PhotoAdjustments,
  HistoryItem,
  Preset,
  HistogramData,
  ImageInfo,
  ViewMode,
} from './types/editor';
import {
  createDefaultAdjustments,
  BUILT_IN_PRESETS,
  blendPresetAdjustments,
} from './lib/presets';
import {
  exportToXmp,
  exportToLrtemplate,
  downloadPresetFile,
  loadPresetFiles,
} from './lib/lightroomParser';
import { SAMPLE_PHOTOS, SamplePhoto } from './lib/sampleImages';
import { WebGLPhotoRenderer } from './lib/webgl/renderer';
import { createDownsampledImage } from './lib/utils/downsample';
import { generatePresetThumbnails } from './lib/webgl/thumbnailGenerator';
import { Header } from './components/Header';
import { LeftSidebar } from './components/LeftSidebar';
import { RightSidebar } from './components/RightSidebar';
import { CenterViewport } from './components/CenterViewport';
import { ExportModal } from './components/ExportModal';
import { Sparkles, Image as ImageIcon, Sliders } from 'lucide-react';
import { createProceduralSampleCanvas } from './lib/utils/proceduralImage';

const CUSTOM_PRESETS_STORAGE_KEY = 'lightroom_studio_custom_presets';
const THEME_STORAGE_KEY = 'lumina_studio_theme';

export default function App() {
  const [activeMobileTab, setActiveMobileTab] = useState<'presets' | 'canvas' | 'adjustments'>('canvas');
  const [theme, setTheme] = useState<'dark' | 'light'>(() => {
    try {
      const saved = localStorage.getItem(THEME_STORAGE_KEY);
      if (saved === 'dark' || saved === 'light') return saved;
    } catch {
      // Theme storage may be unavailable in restricted browser modes.
    }
    return window.matchMedia('(prefers-color-scheme: light)').matches ? 'light' : 'dark';
  });

  useEffect(() => {
    document.documentElement.classList.toggle('lumina-light', theme === 'light');
    document.documentElement.classList.toggle('lumina-dark', theme === 'dark');
    document.documentElement.dataset.theme = theme;
    document.body.classList.toggle('lumina-light', theme === 'light');
    document.body.classList.toggle('lumina-dark', theme === 'dark');
    document.body.dataset.theme = theme;

    try {
      localStorage.setItem(THEME_STORAGE_KEY, theme);
    } catch {
      // Keep the in-memory theme even if persistence is unavailable.
    }
  }, [theme]);

  // Image Source State (Full-Res vs Downsampled Preview)
  const [fullResImageSource, setFullResImageSource] = useState<HTMLImageElement | null>(null);
  const [previewImageSource, setPreviewImageSource] = useState<HTMLCanvasElement | HTMLImageElement | null>(null);

  const [imageInfo, setImageInfo] = useState<ImageInfo | null>(null);
  const [activeSampleId, setActiveSampleId] = useState<string | null>(SAMPLE_PHOTOS[0].id);

  // Photo Adjustments State
  const [adjustments, setAdjustments] = useState<PhotoAdjustments>(createDefaultAdjustments());
  const [baseAdjustments, setBaseAdjustments] = useState<PhotoAdjustments>(createDefaultAdjustments());

  // History Timeline Stack
  const [history, setHistory] = useState<HistoryItem[]>([
    {
      id: 'init',
      timestamp: Date.now(),
      label: 'Initial State',
      adjustments: createDefaultAdjustments(),
    },
  ]);
  const [currentHistoryIndex, setCurrentHistoryIndex] = useState(0);

  // Presets State (Built-In + LocalStorage User Presets)
  const [presets, setPresets] = useState<Preset[]>(() => {
    try {
      const saved = localStorage.getItem(CUSTOM_PRESETS_STORAGE_KEY);
      if (saved) {
        const custom: Preset[] = JSON.parse(saved);
        // Clean out legacy presets that do not match the new format
        const validCustom = custom.filter(
          (p) =>
            !BUILT_IN_PRESETS.some((b) => b.id === p.id) &&
            (p.category === 'User' ||
              p.category === 'My Custom Presets' ||
              p.category === 'Imported XMP' ||
              p.category === 'Imported LRTemplates' ||
              p.format === 'xmp' ||
              p.format === 'lrtemplate' ||
              p.format === 'custom')
        );
        return [...BUILT_IN_PRESETS, ...validCustom];
      }
    } catch (e) {
      console.warn('Failed to parse custom presets:', e);
    }
    return BUILT_IN_PRESETS;
  });

  const [activePresetId, setActivePresetId] = useState<string | null>('preset-original');
  const [activePresetObj, setActivePresetObj] = useState<Preset | null>(null);
  const [presetIntensity, setPresetIntensity] = useState<number>(100);
  const [presetThumbnails, setPresetThumbnails] = useState<Record<string, string>>({});

  // Histogram Data
  const [histogramData, setHistogramData] = useState<HistogramData>({
    r: new Array(256).fill(0),
    g: new Array(256).fill(0),
    b: new Array(256).fill(0),
    l: new Array(256).fill(0),
    maxVal: 1,
    hasHighlightClipping: false,
    hasShadowClipping: false,
  });

  const [showHighlightClipping, setShowHighlightClipping] = useState(false);
  const [showShadowClipping, setShowShadowClipping] = useState(false);

  // Viewport & Zoom
  const [viewMode, setViewMode] = useState<ViewMode>('single');
  const [zoom, setZoom] = useState(1.0);
  const [isComparing, setIsComparing] = useState(false);
  const [isCropActive, setIsCropActive] = useState(false);

  // Export Modal
  const [isExportModalOpen, setIsExportModalOpen] = useState(false);

  // WebGL Renderer Reference
  const rendererRef = useRef<WebGLPhotoRenderer | null>(null);
  const historyDebounceRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const clearHistoryDebounce = () => {
    if (historyDebounceRef.current !== null) {
      clearTimeout(historyDebounceRef.current);
      historyDebounceRef.current = null;
    }
  };

  useEffect(() => {
    return () => {
      if (historyDebounceRef.current !== null) {
        clearTimeout(historyDebounceRef.current);
      }
    };
  }, []);

  // Generate Preset Thumbnails whenever previewImageSource or presets change
  useEffect(() => {
    if (previewImageSource) {
      generatePresetThumbnails(previewImageSource, presets, (batch) => {
        setPresetThumbnails((prev) => ({ ...prev, ...batch }));
      });
    }
  }, [previewImageSource, presets]);

  // Load Initial Default Sample Photo
  useEffect(() => {
    loadPhotoFromUrl(SAMPLE_PHOTOS[0].url, SAMPLE_PHOTOS[0].title);
  }, []);

  // Reference to current active Blob URL for cleanup
  const currentBlobUrlRef = useRef<string | null>(null);

  // Helper to load image from URL
  const loadPhotoFromUrl = (url: string, name: string) => {
    if (currentBlobUrlRef.current) {
      URL.revokeObjectURL(currentBlobUrlRef.current);
      currentBlobUrlRef.current = null;
    }

    const img = new Image();
    if (url.startsWith('http')) {
      img.crossOrigin = 'anonymous';
    }
    img.onload = () => {
      clearHistoryDebounce();
      setFullResImageSource(img);
      const downsampled = createDownsampledImage(img, 2048);
      setPreviewImageSource(downsampled);

      setImageInfo({
        name,
        width: img.naturalWidth || img.width || 1920,
        height: img.naturalHeight || img.height || 1080,
        type: 'image/jpeg',
      });

      const defaultAdj = createDefaultAdjustments();
      setBaseAdjustments(defaultAdj);
      setAdjustments(defaultAdj);
      setHistory([
        {
          id: `init-${Date.now()}`,
          timestamp: Date.now(),
          label: 'Imported Photo',
          adjustments: defaultAdj,
        },
      ]);
      setCurrentHistoryIndex(0);
      setActivePresetId('preset-original');
      setActivePresetObj(null);
      setPresetIntensity(100);
      setZoom(1.0);
    };
    img.onerror = (err) => {
      console.warn('Failed to load image URL, initializing procedural fallback canvas:', err);
      clearHistoryDebounce();
      const fallbackCanvas = createProceduralSampleCanvas(1920, 1280);
      setFullResImageSource(fallbackCanvas as unknown as HTMLImageElement);
      const downsampled = createDownsampledImage(fallbackCanvas, 2048);
      setPreviewImageSource(downsampled);

      setImageInfo({
        name: `${name} (Offline Canvas)`,
        width: 1920,
        height: 1280,
        type: 'image/jpeg',
      });

      const defaultAdj = createDefaultAdjustments();
      setBaseAdjustments(defaultAdj);
      setAdjustments(defaultAdj);
      setHistory([
        {
          id: `init-${Date.now()}`,
          timestamp: Date.now(),
          label: 'Imported Photo',
          adjustments: defaultAdj,
        },
      ]);
      setCurrentHistoryIndex(0);
      setActivePresetId('preset-original');
      setActivePresetObj(null);
      setPresetIntensity(100);
      setZoom(1.0);
    };
    img.src = url;
  };

  // Helper to load image from local File object
  const handleLoadFile = (file: File) => {
    if (currentBlobUrlRef.current) {
      URL.revokeObjectURL(currentBlobUrlRef.current);
    }
    const blobUrl = URL.createObjectURL(file);
    currentBlobUrlRef.current = blobUrl;

    const img = new Image();
    img.onload = () => {
      clearHistoryDebounce();
      setFullResImageSource(img);
      const downsampled = createDownsampledImage(img, 2048);
      setPreviewImageSource(downsampled);

      setImageInfo({
        name: file.name,
        width: img.naturalWidth || img.width || 1920,
        height: img.naturalHeight || img.height || 1080,
        fileSize: `${(file.size / 1024 / 1024).toFixed(2)} MB`,
        type: file.type,
      });
      setActiveSampleId(null);

      const defaultAdj = createDefaultAdjustments();
      setBaseAdjustments(defaultAdj);
      setAdjustments(defaultAdj);
      setHistory([
        {
          id: `init-${Date.now()}`,
          timestamp: Date.now(),
          label: 'Opened Local File',
          adjustments: defaultAdj,
        },
      ]);
      setCurrentHistoryIndex(0);
      setActivePresetId('preset-original');
      setActivePresetObj(null);
      setPresetIntensity(100);
      setZoom(1.0);
    };
    img.onerror = (err) => {
      console.error('Failed to load local file image:', err);
    };
    img.src = blobUrl;
  };

  // Adjustments Update Handler with History Stack Logging (Debounced history logging)
  const handleAdjustmentsChange = useCallback(
    (newAdj: PhotoAdjustments, actionLabel = 'Adjustment') => {
      // Immediate 60fps canvas render update
      setBaseAdjustments(newAdj);
      setAdjustments(newAdj);

      // Debounce history timeline entries so slider dragging doesn't flood history
      clearHistoryDebounce();

      historyDebounceRef.current = setTimeout(() => {
        historyDebounceRef.current = null;
        const newHistoryItem: HistoryItem = {
          id: `hist-${Date.now()}`,
          timestamp: Date.now(),
          label: actionLabel,
          adjustments: newAdj,
        };

        setHistory((prev) => {
          const sliced = prev.slice(0, currentHistoryIndex + 1);
          return [...sliced, newHistoryItem];
        });
        setCurrentHistoryIndex((prev) => prev + 1);
      }, 300);
    },
    [currentHistoryIndex]
  );

  // Preset Selection & Blending Handlers
  const handleSelectPreset = (preset: Preset) => {
    clearHistoryDebounce();
    setActivePresetId(preset.id);
    setActivePresetObj(preset.id === 'preset-original' ? null : preset);
    setPresetIntensity(100);

    const defaultBase = createDefaultAdjustments();
    const targetAdjustments =
      preset.id === 'preset-original'
        ? defaultBase
        : blendPresetAdjustments(defaultBase, preset.adjustments, 100);

    setBaseAdjustments(defaultBase);
    setAdjustments(targetAdjustments);

    const newHistoryItem: HistoryItem = {
      id: `preset-${Date.now()}`,
      timestamp: Date.now(),
      label: `Preset: ${preset.name}`,
      adjustments: targetAdjustments,
    };

    setHistory((prev) => [...prev.slice(0, currentHistoryIndex + 1), newHistoryItem]);
    setCurrentHistoryIndex((prev) => prev + 1);
  };

  const handlePresetIntensityChange = (intensity: number) => {
    setPresetIntensity(intensity);
    if (activePresetObj) {
      const blended = blendPresetAdjustments(baseAdjustments, activePresetObj.adjustments, intensity);
      setAdjustments(blended);
    }
  };

  // Undo / Redo Handlers
  const handleUndo = () => {
    const hasPendingChange = historyDebounceRef.current !== null;
    clearHistoryDebounce();

    if (hasPendingChange) {
      setAdjustments(history[currentHistoryIndex].adjustments);
      setBaseAdjustments(history[currentHistoryIndex].adjustments);
      return;
    }

    if (currentHistoryIndex > 0) {
      const nextIndex = currentHistoryIndex - 1;
      setCurrentHistoryIndex(nextIndex);
      setAdjustments(history[nextIndex].adjustments);
      setBaseAdjustments(history[nextIndex].adjustments);
    }
  };

  const handleRedo = () => {
    if (currentHistoryIndex >= history.length - 1) return;

    clearHistoryDebounce();
    const nextIndex = currentHistoryIndex + 1;
    setCurrentHistoryIndex(nextIndex);
    setAdjustments(history[nextIndex].adjustments);
    setBaseAdjustments(history[nextIndex].adjustments);
  };

  const handleRevertToOriginal = () => {
    const defaultAdj = createDefaultAdjustments();
    handleAdjustmentsChange(defaultAdj, 'Revert to Original');
    setActivePresetId('preset-original');
    setActivePresetObj(null);
  };

  const handleSaveCustomPreset = (name: string) => {
    const newPreset: Preset = {
      id: `custom-preset-${Date.now()}`,
      name,
      category: 'My Custom Presets',
      description: 'Custom user preset created in Lumina Studio',
      format: 'custom',
      adjustments: { ...adjustments },
    };

    const updatedPresets = [...presets, newPreset];
    setPresets(updatedPresets);
    setActivePresetId(newPreset.id);
    setActivePresetObj(newPreset);

    const toSave = updatedPresets.filter((p) => !BUILT_IN_PRESETS.some((b) => b.id === p.id));
    localStorage.setItem(CUSTOM_PRESETS_STORAGE_KEY, JSON.stringify(toSave));
  };

  const handleDeleteCustomPreset = (id: string) => {
    const updatedPresets = presets.filter((p) => p.id !== id);
    setPresets(updatedPresets);
    const toSave = updatedPresets.filter((p) => !BUILT_IN_PRESETS.some((b) => b.id === p.id));
    localStorage.setItem(CUSTOM_PRESETS_STORAGE_KEY, JSON.stringify(toSave));

    if (activePresetId === id) {
      setActivePresetId('preset-original');
      setActivePresetObj(null);
    }
  };

  const handleImportPresetFiles = async (files: FileList | File[]) => {
    try {
      const loaded = await loadPresetFiles(files);
      if (loaded.length === 0) return;

      const existingIds = new Set(presets.map((p) => p.id));
      const newItems = loaded.filter((p) => !existingIds.has(p.id));
      const updatedPresets = [...presets, ...newItems];

      setPresets(updatedPresets);

      // Save custom / imported presets to storage
      const toSave = updatedPresets.filter((p) => !BUILT_IN_PRESETS.some((b) => b.id === p.id));
      localStorage.setItem(CUSTOM_PRESETS_STORAGE_KEY, JSON.stringify(toSave));

      // If single preset was dropped or selected, activate it immediately
      if (loaded.length === 1) {
        handleSelectPreset(loaded[0]);
      } else {
        handleAdjustmentsChange(adjustments, `Imported ${loaded.length} Lightroom presets`);
      }
    } catch (err) {
      console.error('Error importing preset files:', err);
    }
  };

  const handleExportXmp = (targetPreset?: Preset) => {
    const presetToExport = targetPreset || activePresetObj;
    const name = presetToExport ? presetToExport.name : 'Lumina_Studio_Preset';
    const adjToExport: PhotoAdjustments = presetToExport
      ? { ...createDefaultAdjustments(), ...presetToExport.adjustments }
      : adjustments;
    const xml = exportToXmp(name, adjToExport, presetToExport?.category || 'User');
    const safeFilename = `${name.replace(/[^a-zA-Z0-9_-]/g, '_')}.xmp`;
    downloadPresetFile(safeFilename, xml, 'application/xml');
  };

  const handleExportLrtemplate = (targetPreset?: Preset) => {
    const presetToExport = targetPreset || activePresetObj;
    const name = presetToExport ? presetToExport.name : 'Lumina_Studio_Preset';
    const adjToExport: PhotoAdjustments = presetToExport
      ? { ...createDefaultAdjustments(), ...presetToExport.adjustments }
      : adjustments;
    const lua = exportToLrtemplate(name, adjToExport, presetToExport?.category || 'User');
    const safeFilename = `${name.replace(/[^a-zA-Z0-9_-]/g, '_')}.lrtemplate`;
    downloadPresetFile(safeFilename, lua, 'text/plain');
  };

  const handleExportPresetJSON = (targetPreset?: Preset) => {
    const presetToExport = targetPreset || activePresetObj;
    const name = presetToExport ? presetToExport.name : 'Lumina_Studio_Preset';
    const adjToExport = presetToExport ? presetToExport.adjustments : adjustments;
    const jsonStr = JSON.stringify(
      {
        id: presetToExport?.id || `preset-${Date.now()}`,
        name,
        category: presetToExport?.category || 'User',
        adjustments: adjToExport,
      },
      null,
      2
    );
    const safeFilename = `${name.replace(/[^a-zA-Z0-9_-]/g, '_')}.json`;
    downloadPresetFile(safeFilename, jsonStr, 'application/json');
  };

  const handleClearAllCustomPresets = () => {
    setPresets(BUILT_IN_PRESETS);
    localStorage.removeItem(CUSTOM_PRESETS_STORAGE_KEY);
    setActivePresetId('preset-original');
    setActivePresetObj(null);
    handleAdjustmentsChange(createDefaultAdjustments(), 'Reset Preset Library');
  };

  // Keyboard Shortcuts
  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      if (
        document.activeElement?.tagName === 'INPUT' ||
        document.activeElement?.tagName === 'TEXTAREA'
      ) {
        return;
      }

      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'z') {
        if (e.shiftKey) {
          handleRedo();
        } else {
          handleUndo();
        }
      } else if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'y') {
        handleRedo();
      } else if (e.key === '\\') {
        setIsComparing(true);
      }
    };

    const handleKeyUp = (e: KeyboardEvent) => {
      if (e.key === '\\') {
        setIsComparing(false);
      }
    };

    window.addEventListener('keydown', handleKeyDown);
    window.addEventListener('keyup', handleKeyUp);
    return () => {
      window.removeEventListener('keydown', handleKeyDown);
      window.removeEventListener('keyup', handleKeyUp);
    };
  }, [currentHistoryIndex, history]);

  // Render Frame Callback -> Set Histogram Data
  const handleRenderFrame = useCallback((data?: HistogramData) => {
    if (data) {
      setHistogramData(data);
    }
  }, []);

  return (
    <div
      className={`lumina-app flex h-screen w-screen flex-col overflow-hidden font-sans antialiased select-none ios-spring relative ${
        theme === 'light' ? 'ios-light-mode' : 'ios-dark-mode'
      } ${theme === 'light' ? 'lumina-light' : 'lumina-dark'} bg-[#070611] text-neutral-100`}
    >
      {/* Ambient Liquid Glass Aurora Caustics Background (Refracted through panels & docks) */}
      <div className="pointer-events-none absolute inset-0 overflow-hidden z-0">
        <div className="absolute -top-[12%] -left-[8%] w-[55vw] h-[55vw] rounded-full bg-gradient-to-br from-fuchsia-600/20 via-purple-600/15 to-transparent blur-[120px] animate-aurora-1" />
        <div className="absolute top-[28%] -right-[12%] w-[50vw] h-[50vw] rounded-full bg-gradient-to-bl from-indigo-600/18 via-violet-600/15 to-transparent blur-[130px] animate-aurora-2" />
        <div className="absolute -bottom-[15%] left-[25%] w-[55vw] h-[45vw] rounded-full bg-gradient-to-tr from-cyan-600/15 via-fuchsia-600/12 to-transparent blur-[130px] animate-aurora-3" />
      </div>

      {/* Top Header Navigation Bar */}
      <Header
        theme={theme}
        onToggleTheme={() => setTheme((current) => (current === 'dark' ? 'light' : 'dark'))}
        canUndo={currentHistoryIndex > 0}
        canRedo={currentHistoryIndex < history.length - 1}
        onUndo={handleUndo}
        onRedo={handleRedo}
        onRevert={handleRevertToOriginal}
        viewMode={viewMode}
        onChangeViewMode={setViewMode}
        zoom={zoom}
        onChangeZoom={setZoom}
        onFitZoom={() => setZoom(1.0)}
        isComparing={isComparing}
        onStartCompare={() => setIsComparing(true)}
        onEndCompare={() => setIsComparing(false)}
        onFileUpload={(e) => {
          if (e.target.files?.[0]) handleLoadFile(e.target.files[0]);
        }}
        onOpenExportModal={() => setIsExportModalOpen(true)}
      />

      {/* Main Studio Workspace */}
      <div className="flex flex-1 overflow-hidden relative z-10">
        {/* Left Sidebar (Presets & Library) */}
        <div className={`h-full ${activeMobileTab === 'presets' ? 'w-full flex' : 'hidden md:flex'} shrink-0 z-20`}>
          <LeftSidebar
            histogramData={histogramData}
            showHighlightClipping={showHighlightClipping}
            showShadowClipping={showShadowClipping}
            onToggleHighlightClipping={() => setShowHighlightClipping(!showHighlightClipping)}
            onToggleShadowClipping={() => setShowShadowClipping(!showShadowClipping)}
            presets={presets}
            activePresetId={activePresetId}
            presetIntensity={presetIntensity}
            onPresetIntensityChange={handlePresetIntensityChange}
            presetThumbnails={presetThumbnails}
            onSelectPreset={handleSelectPreset}
            onImportPresetFiles={handleImportPresetFiles}
            onExportXmp={handleExportXmp}
            onExportLrtemplate={handleExportLrtemplate}
            onExportJson={handleExportPresetJSON}
            onSaveCustomPreset={handleSaveCustomPreset}
            onDeleteCustomPreset={handleDeleteCustomPreset}
            onClearAllCustomPresets={handleClearAllCustomPresets}
            history={history}
            currentHistoryIndex={currentHistoryIndex}
            onSelectHistoryItem={(idx) => {
              clearHistoryDebounce();
              setCurrentHistoryIndex(idx);
              setAdjustments(history[idx].adjustments);
              setBaseAdjustments(history[idx].adjustments);
            }}
            imageInfo={imageInfo}
            onSelectSamplePhoto={(sample: SamplePhoto) => {
              setActiveSampleId(sample.id);
              loadPhotoFromUrl(sample.url, sample.title);
            }}
            activeSampleId={activeSampleId}
          />
        </div>

        {/* Center Viewport Canvas Workstation */}
        <div className={`h-full flex-1 ${activeMobileTab === 'canvas' ? 'flex w-full' : 'hidden md:flex'}`}>
          <CenterViewport
            imageSource={previewImageSource}
            adjustments={adjustments}
            viewMode={viewMode}
            zoom={zoom}
            onZoomChange={setZoom}
            isComparing={isComparing}
            isCropActive={isCropActive}
            onToggleCropActive={(active) =>
              setIsCropActive(typeof active === 'boolean' ? active : !isCropActive)
            }
            onCropChange={(newCrop) => handleAdjustmentsChange({ ...adjustments, crop: newCrop })}
            onMaskChange={(newMask) => handleAdjustmentsChange({ ...adjustments, mask: newMask })}
            onResetCrop={() =>
              handleAdjustmentsChange({
                ...adjustments,
                crop: {
                  aspectRatio: 'free',
                  rotation: 0,
                  flipH: false,
                  flipV: false,
                  x: 0,
                  y: 0,
                  width: 1,
                  height: 1,
                },
              })
            }
            showHighlightClipping={showHighlightClipping}
            showShadowClipping={showShadowClipping}
            onRendererReady={(renderer) => {
              rendererRef.current = renderer;
            }}
            onRenderFrame={handleRenderFrame}
            onDropImage={handleLoadFile}
            onViewModeChange={setViewMode}
            onCompareStart={() => setIsComparing(true)}
            onCompareEnd={() => setIsComparing(false)}
            onResetAll={handleRevertToOriginal}
          />
        </div>

        {/* Right Sidebar (Develop Controls) */}
        <div className={`h-full ${activeMobileTab === 'adjustments' ? 'w-full flex' : 'hidden md:flex'} shrink-0 z-20`}>
          <RightSidebar
            adjustments={adjustments}
            isCropActive={isCropActive}
            onToggleCropActive={() => setIsCropActive(!isCropActive)}
            onChange={handleAdjustmentsChange}
            onResetAll={handleRevertToOriginal}
          />
        </div>
      </div>

      {/* Mobile Bottom Navigation Bar (< md screens) */}
      <nav
        className="md:hidden flex h-14 w-full items-center justify-around backdrop-blur-2xl z-30 shrink-0 select-none liquid-glass-bar border-t border-white/10"
      >
        <button
          onClick={() => setActiveMobileTab('presets')}
          className={`flex flex-col items-center justify-center gap-1 w-full h-full text-[10px] font-extrabold uppercase tracking-wider transition-colors cursor-pointer ${
            activeMobileTab === 'presets'
              ? 'text-fuchsia-400 drop-shadow-[0_0_8px_rgba(217,70,239,0.5)]'
              : 'text-neutral-400 hover:text-white'
          }`}
        >
          <Sparkles className="h-4 w-4" />
          <span>Presets</span>
        </button>

        <button
          onClick={() => setActiveMobileTab('canvas')}
          className={`flex flex-col items-center justify-center gap-1 w-full h-full text-[10px] font-extrabold uppercase tracking-wider transition-colors cursor-pointer ${
            activeMobileTab === 'canvas'
              ? 'text-fuchsia-400 drop-shadow-[0_0_8px_rgba(217,70,239,0.5)]'
              : 'text-neutral-400 hover:text-white'
          }`}
        >
          <ImageIcon className="h-4 w-4" />
          <span>Canvas</span>
        </button>

        <button
          onClick={() => setActiveMobileTab('adjustments')}
          className={`flex flex-col items-center justify-center gap-1 w-full h-full text-[10px] font-extrabold uppercase tracking-wider transition-colors cursor-pointer ${
            activeMobileTab === 'adjustments'
              ? 'text-fuchsia-400 drop-shadow-[0_0_8px_rgba(217,70,239,0.5)]'
              : 'text-neutral-400 hover:text-white'
          }`}
        >
          <Sliders className="h-4 w-4" />
          <span>Develop</span>
        </button>
      </nav>

      {/* Export Modal */}
      <ExportModal
        isOpen={isExportModalOpen}
        onClose={() => setIsExportModalOpen(false)}
        adjustments={adjustments}
        imageInfo={imageInfo}
        renderer={rendererRef.current}
        fullResImageSource={fullResImageSource}
      />
    </div>
  );
}
