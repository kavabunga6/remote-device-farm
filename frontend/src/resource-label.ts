import { t } from './i18n';
import { DEVICE_KIND_LABEL } from './devices';
import type { ResourceKind, ResourceSelector } from './resource-api';
import { browserLabel } from './browser-label';

export const resourceKindLabel = (kind: ResourceKind) => kind === 'emulator' ? t('ui.e6033cd72f50') : DEVICE_KIND_LABEL[kind];

export const selectorLabel = (selector: ResourceSelector) => selector.kind === 'browser' ? browserLabel(selector)
  : [resourceKindLabel(selector.kind), selector.model, selector.osVersion].filter(Boolean).join(' · ');
