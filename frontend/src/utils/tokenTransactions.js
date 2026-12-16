export const ADMIN_DEDUCTION_LABEL = 'Deduction'

export function isAdminDeduction(tx) {
  return tx?.type === 'DEDUCTION' &&
    typeof tx.referenceId === 'string' && tx.referenceId.startsWith('ADM:')
}
