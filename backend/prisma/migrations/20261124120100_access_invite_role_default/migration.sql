-- Default do cargo do convite. Separado da migration anterior porque o valor
-- 'ELIXIR_ALPHA' do enum só pode ser usado depois que a transação que o criou
-- fez commit (Prisma roda cada migration na sua própria transação).
ALTER TABLE "AccessInvite" ALTER COLUMN "role" SET DEFAULT 'ELIXIR_ALPHA';
