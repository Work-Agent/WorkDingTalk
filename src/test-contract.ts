export type TestPerson = { id: string; name: string };
export type TestScope = {
  processCode: string;
  organizationId: string;
  accountId: string;
  people: TestPerson[];
  instances: string[];
};

export type TestField = {
  name: string;
  input: 'text' | 'textarea' | 'number' | 'date' | 'select';
  required: boolean;
  options?: string[];
};

export type TestForm = {
  title: string;
  departments: TestPerson[];
  fields: TestField[];
  people: TestPerson[];
};

export type TestAction = 'create' | 'approve' | 'reject' | 'transfer';
export type Confirmation = {
  confirmationSecret?: string;
  title: string;
  lines: string[];
  selections?: Array<{ key: string; name: string; required: boolean }>;
  people?: TestPerson[];
};
