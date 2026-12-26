-- Empty development installation only. Never remove a closure barrier after intake.
begin;
lock table orbis_customer.maya_closures in access exclusive mode;
do $$begin if exists(select from orbis_customer.maya_closures) then raise exception 'PRESERVE_CLOSURES'; end if; end$$;
lock table orbis_customer.maya_associations in access exclusive mode;
do $$begin if exists(select from orbis_customer.maya_associations) then raise exception 'PRESERVE_ASSOCIATIONS'; end if; end$$;
drop function public.orbis_maya_associate(uuid,uuid);
drop table orbis_customer.maya_associations;
drop trigger maya_birth_closed on orbis_customer.maya_birth_profiles;
drop trigger maya_binding_closed on orbis_customer.product_bindings;
drop trigger maya_grant_closed on orbis_membership.maya_grants;
drop function orbis_customer.guard_maya_closed();
drop function public.orbis_maya_deletion(uuid,uuid,uuid);
drop function orbis_customer.maya_deletion(uuid,uuid,uuid);
drop function orbis_customer.finish_maya_deletion(uuid,uuid);
drop function orbis_customer.lock_maya_session(uuid,uuid);
drop table orbis_customer.maya_closures;
commit;
