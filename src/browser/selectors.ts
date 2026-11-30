import type { ContactFieldName } from '../core/state.js';

export const ESPO_SELECTORS = {
  loginForm: 'form#login-form',
  loginButton: 'button#btn-login[type="submit"]',
  navToggle: 'button.navbar-toggle[data-action="toggleCollapsable"]',
  navContacts: 'li[data-name="Contact"] > a.nav-link[href="#Contact"]',
  createContactBtn: 'a[data-name="create"][data-action="create"][href="#Contact/create"]',
  saveBtn: 'button[data-action="save"][data-name="save"]',
  cancelBtn: 'button[data-action="cancel"][data-name="cancel"]',
  duplicateModal: '.modal-dialog',
  duplicateSaveBtn: '.modal-dialog button[data-name="save"]',
  detailHeaderTitle:
    '.page-header h3.header-title .header-breadcrumbs .breadcrumb-item .title',
  detailDropdownToggle: '.detail-button-container .dropdown-toggle',
  detailDeleteAction: 'a[data-action="delete"]',
  deleteConfirmBtn: '.modal-dialog button.btn-danger, .modal-dialog button[data-name="confirm"]',
  listSearchInput: 'input[data-name="textFilter"]',
  listSearchBtn: 'button[data-action="search"]',
  listFirstLink: '.list-container a.link',
  autocompleteSuggestion: '.autocomplete-suggestions .autocomplete-suggestion',
} as const;

export const FIELD_SELECTORS: Record<ContactFieldName, string> = {
  salutation: '.cell[data-name="name"] .selectize-control',
  firstName: 'input[data-name="firstName"]',
  lastName: 'input[data-name="lastName"]',
  email: '.cell[data-name="emailAddress"] input[type="email"].form-control.email-address',
  phone: '.cell[data-name="phoneNumber"] input.form-control.phone-number',
  account: '.cell[data-name="accounts"] input.main-element.form-control[placeholder="Select"]',
  description: 'textarea[data-name="description"]',
  addressStreet: 'textarea[data-name="addressStreet"]',
  addressCity: 'input[data-name="addressCity"]',
  addressCountry: 'input[data-name="addressCountry"]',
};

export const FIELD_CONTAINER_SELECTORS: Record<ContactFieldName, string> = {
  salutation: '.cell[data-name="name"] .selectize-control',
  firstName: 'input[data-name="firstName"]',
  lastName: 'input[data-name="lastName"]',
  email: '.cell[data-name="emailAddress"]',
  phone: '.cell[data-name="phoneNumber"]',
  account: '.cell[data-name="accounts"]',
  description: '.cell[data-name="description"]',
  addressStreet: 'textarea[data-name="addressStreet"]',
  addressCity: 'input[data-name="addressCity"]',
  addressCountry: 'input[data-name="addressCountry"]',
};
