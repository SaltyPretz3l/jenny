/**
 * renderer/inventory/index.js
 *
 * Barrel file — aggregates all inventory primitives into globalThis.inventory
 * (using live getters for lazy-loaded primitives) and performs one-time
 * delegated handler initialization.
 */
(function (root) {
  'use strict';

  // toggle-switch's UMD returns a { toggleSwitch, toggle, setChecked,
  // initToggleHandlers } module object. The barrel exposes the render FUNCTION
  // with the imperative helpers attached (the segmentedControl convention), so
  // `inventory.toggleSwitch.setChecked(...)` works the same as reaching the
  // raw inventoryToggleSwitch module.
  var toggleSwitchModule = root.inventoryToggleSwitch;
  var toggleSwitchFn = toggleSwitchModule
    ? (typeof toggleSwitchModule === 'function' ? toggleSwitchModule : toggleSwitchModule.toggleSwitch)
    : undefined;
  if (toggleSwitchFn && toggleSwitchModule && typeof toggleSwitchModule !== 'function') {
    toggleSwitchFn.toggle = toggleSwitchModule.toggle;
    toggleSwitchFn.setChecked = toggleSwitchModule.setChecked;
    toggleSwitchFn.setDisabled = toggleSwitchModule.setDisabled;
    toggleSwitchFn.initToggleHandlers = toggleSwitchModule.initToggleHandlers;
  }
  var checkboxModule = root.inventoryCheckbox;
  var checkboxFn = checkboxModule
    ? (typeof checkboxModule === 'function' ? checkboxModule : checkboxModule.checkbox)
    : undefined;
  if (checkboxFn && checkboxModule) checkboxFn.setChecked = checkboxModule.setChecked;

  var inventory = {
    resizableDivider: root.inventoryResizableDivider,
    badge: root.inventoryBadge,
    spinner: root.inventorySpinner,
    stateIcon: root.inventoryStateIcon,
    emptyNote: root.inventoryEmptyNote,
    collapsible: root.inventoryCollapsible,
    codeBlock: root.inventoryCodeBlock,
    progressBar: root.inventoryProgressBar,
    statusRow: root.inventoryStatusRow,
    numberInput: root.inventoryNumberInput,
    selectField: root.inventorySelectField,
    toggleSwitch: toggleSwitchFn,
    checkbox: checkboxFn,
    tooltip: root.inventoryTooltip,
    contextMenu: root.inventoryContextMenu,
    anchoredListbox: root.inventoryAnchoredListbox,
    stepModal: root.inventoryStepModal,
    actionButton: root.inventoryActionButton,
    chip: root.inventoryChip,
    popover: root.inventoryPopover,
    segmentedControl: root.inventorySegmentedControl,
    settingsField: root.inventorySettingsField,
  };

  // Register all remaining (including lazy-loaded) inventory modules as live
  // properties so globalThis.inventory exposes all 46 primitives consistently.
  var LAZY_REGISTRY = {
    activityList: 'inventoryActivityList',
    artifactFigure: 'inventoryArtifactFigure',
    boardCard: 'inventoryBoardCard',
    canvasSurface: 'inventoryCanvasSurface',
    compareSlider: 'inventoryCompareSlider',
    connectorLayer: 'inventoryConnectorLayer',
    dateField: 'inventoryDateField',
    drawer: 'inventoryDrawer',
    fileInput: 'inventoryFileInput',
    heatmapCalendar: 'inventoryHeatmapCalendar',
    helpOverlay: 'inventoryHelpOverlay',
    imageEditDraft: 'inventoryImageEditDraft',
    imageViewer: 'inventoryImageViewer',
    inlineTextEditor: 'inventoryInlineTextEditor',
    inlineTitleEditor: 'inventoryInlineTitleEditor',
    masterDetailDialog: 'inventoryMasterDetailDialog',
    noteMarkup: 'inventoryNoteMarkup',
    radioGroup: 'inventoryRadioGroup',
    searchBar: 'inventorySearchBar',
    selectionActionBar: 'inventorySelectionActionBar',
    selectionHandle: 'inventorySelectionHandle',
    textField: 'inventoryTextField',
    timeField: 'inventoryTimeField',
    urlField: 'inventoryUrlField',
  };

  Object.keys(LAZY_REGISTRY).forEach(function (key) {
    var globalName = LAZY_REGISTRY[key];
    Object.defineProperty(inventory, key, {
      enumerable: true,
      configurable: true,
      get: function () { return root[globalName]; },
    });
  });

  /* Install delegated handlers once. */
  if (typeof document !== 'undefined' && !root.__inventoryHandlersInstalled) {
    root.__inventoryHandlersInstalled = true;
    if (inventory.codeBlock && typeof inventory.codeBlock.initCopyHandlers === 'function') {
      inventory.codeBlock.initCopyHandlers(document);
    }
    if (toggleSwitchModule && typeof toggleSwitchModule.initToggleHandlers === 'function') {
      toggleSwitchModule.initToggleHandlers(document);
    }
    if (inventory.collapsible && typeof inventory.collapsible.initCollapsibleHandlers === 'function') {
      inventory.collapsible.initCollapsibleHandlers(document);
    }
    if (inventory.selectField && typeof inventory.selectField.initCutTooltipHandlers === 'function') {
      inventory.selectField.initCutTooltipHandlers(document);
    }
    if (inventory.tooltip && typeof inventory.tooltip.initTooltipHandlers === 'function') {
      inventory.tooltip.initTooltipHandlers(document);
    }
    if (inventory.popover && typeof inventory.popover.initPopoverHandlers === 'function') {
      inventory.popover.initPopoverHandlers(document);
    }
    if (inventory.segmentedControl && typeof inventory.segmentedControl.initSegmentedHandlers === 'function') {
      inventory.segmentedControl.initSegmentedHandlers(document);
    }
  }

  root.inventory = inventory;

  if (typeof module === 'object' && module.exports) {
    module.exports = inventory;
  }
})(typeof globalThis !== 'undefined' ? globalThis : this);
